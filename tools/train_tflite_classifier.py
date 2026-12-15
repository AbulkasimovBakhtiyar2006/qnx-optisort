#!/usr/bin/env python3
"""
QNX-OptiSort XR — train the material classifier that qnx_sorter_rt loads with --tflite-model.

1. Collect crops on the target (or on the host dev build fed by the browser camera):
       qnx_sorter_rt --camera 1 --dump-dir /data/share/optisort/dataset --dump-every 3
   Each object the pixel segmenter finds is saved as a small PPM in metal/, plastic/, hazard/
   or unknown/, by the pixel classifier's guess.
2. Copy the folder to the host and fix the labels by moving files between folders.
   Folder names are the labels; tflite_classifier.cc maps them to nozzles by keyword
   (metal/can/alumin/steel/tin -> 1, plastic/pet/bottle -> 2, batt/lithium/hazard -> 3).
   Keep unknown/ (or add background/) for things that must not be ejected: those fall back to
   the pixel classifier on the target.
3. Train and export:
       python3 tools/train_tflite_classifier.py dataset/ -o build/model
   -> build/model/optisort_materials.tflite and labels.txt ("0 metal" ...), then on the target:
       qnx_sorter_rt --camera 1 --tflite-model optisort_materials.tflite --tflite-labels labels.txt

The input matches tflite_classifier.cc: RGB crop of the 160x100 vision frame (blob + 15 %
padding) resized to SIZE x SIZE; float32 models get p/127.5 - 1, uint8 models (--quantize) get
the raw pixel. `--check` only scans the dataset and needs no TensorFlow.

Needs: pip install tensorflow pillow numpy  (training runs on the host, not on QNX)
"""

import argparse
import os
import random
import sys

IMG_EXT = (".ppm", ".png", ".jpg", ".jpeg", ".bmp")
SKIP_DIRS = {"frames"}


def scan(dataset):
    classes = []
    files = []
    for name in sorted(os.listdir(dataset)):
        path = os.path.join(dataset, name)
        if not os.path.isdir(path) or name in SKIP_DIRS or name.startswith("."):
            continue
        imgs = [os.path.join(path, f) for f in sorted(os.listdir(path)) if f.lower().endswith(IMG_EXT)]
        if not imgs:
            continue
        classes.append(name)
        files.extend((p, len(classes) - 1) for p in imgs)
    return classes, files


def nozzle_for_label(label):
    """Same keyword mapping as nozzle_for_label() in qnx/src/tflite_classifier.cc."""
    l = label.lower()
    if any(k in l for k in ("batt", "li-ion", "lithium", "hazard")):
        return 3
    if any(k in l for k in ("metal", "alumin", "steel", "tin", "can")):
        return 1
    if any(k in l for k in ("plastic", "pet", "bottle", "polymer")):
        return 2
    return 0


def load_images(files, size):
    import numpy as np
    from PIL import Image

    x = np.zeros((len(files), size, size, 3), dtype=np.uint8)
    y = np.zeros((len(files),), dtype=np.int64)
    for i, (path, label) in enumerate(files):
        # Nearest-neighbour, like the resize in tflite_classifier.cc.
        img = Image.open(path).convert("RGB").resize((size, size), Image.NEAREST)
        x[i] = np.asarray(img, dtype=np.uint8)
        y[i] = label
    return x, y


def build_model(tf, size, num_classes):
    L = tf.keras.layers
    inp = L.Input((size, size, 3), dtype="float32")  # already in [-1, 1]
    x = L.RandomFlip("horizontal_and_vertical")(inp)
    x = L.RandomRotation(0.08)(x)
    x = L.RandomContrast(0.15)(x)
    for filters in (16, 32, 64):
        x = L.Conv2D(filters, 3, padding="same", use_bias=False)(x)
        x = L.BatchNormalization()(x)
        x = L.ReLU()(x)
        x = L.MaxPooling2D()(x)
    x = L.Conv2D(96, 3, padding="same", activation="relu")(x)
    x = L.GlobalAveragePooling2D()(x)
    x = L.Dropout(0.3)(x)
    out = L.Dense(num_classes, activation="softmax")(x)
    model = tf.keras.Model(inp, out)
    model.compile(optimizer=tf.keras.optimizers.Adam(1e-3),
                  loss="sparse_categorical_crossentropy", metrics=["accuracy"])
    return model


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("dataset", help="folder with one sub-folder per label (as written by --dump-dir)")
    ap.add_argument("-o", "--out", default="build/model", help="output folder (default build/model)")
    ap.add_argument("--size", type=int, default=64, help="model input size (default 64)")
    ap.add_argument("--epochs", type=int, default=40)
    ap.add_argument("--val", type=float, default=0.2, help="validation fraction (default 0.2)")
    ap.add_argument("--quantize", action="store_true", help="full-integer model with uint8 input/output")
    ap.add_argument("--check", action="store_true", help="only scan the dataset (no TensorFlow needed)")
    ap.add_argument("--seed", type=int, default=1)
    args = ap.parse_args()

    classes, files = scan(args.dataset)
    if not classes:
        sys.exit(f"no labelled images under {args.dataset} (expected sub-folders such as metal/ plastic/ hazard/)")
    counts = [sum(1 for _, l in files if l == i) for i in range(len(classes))]
    print(f"dataset {args.dataset}: {len(files)} images")
    for name, n in zip(classes, counts):
        noz = nozzle_for_label(name)
        target = {0: "no ejection (pixel classifier fallback)", 1: "nozzle 1 METAL",
                  2: "nozzle 2 PLASTIC", 3: "nozzle 3 HAZARD"}[noz]
        print(f"  {name:<12} {n:>5}  -> {target}")
    if len(classes) < 2:
        sys.exit("need at least two labels to train a classifier")
    small = [c for c, n in zip(classes, counts) if n < 20]
    if small:
        print(f"warning: few images for {', '.join(small)} (aim for 50+ per label)")
    if args.check:
        return

    try:
        import numpy as np
        import tensorflow as tf
    except ImportError as e:
        sys.exit(f"{e}: pip install tensorflow pillow numpy")

    random.seed(args.seed)
    tf.keras.utils.set_random_seed(args.seed)
    random.shuffle(files)
    n_val = max(1, int(len(files) * args.val))
    val_files, train_files = files[:n_val], files[n_val:]
    xtr, ytr = load_images(train_files, args.size)
    xva, yva = load_images(val_files, args.size)

    def to_float(x):
        return x.astype("float32") / 127.5 - 1.0  # what tflite_classifier.cc feeds a float32 model

    # Balance the labels: the line sees far more plastic than batteries.
    total = len(ytr)
    class_weight = {i: total / (len(classes) * max(1, int((ytr == i).sum()))) for i in range(len(classes))}

    model = build_model(tf, args.size, len(classes))
    model.fit(to_float(xtr), ytr, validation_data=(to_float(xva), yva), epochs=args.epochs, batch_size=32,
              class_weight=class_weight, verbose=2,
              callbacks=[tf.keras.callbacks.EarlyStopping(patience=8, restore_best_weights=True)])

    pred = model.predict(to_float(xva), verbose=0).argmax(axis=1)
    acc = float((pred == yva).mean())
    print(f"\nvalidation accuracy: {acc:.3f} on {len(yva)} images")
    print("confusion (rows = true, cols = predicted): " + " ".join(classes))
    for i, name in enumerate(classes):
        row = [int(((yva == i) & (pred == j)).sum()) for j in range(len(classes))]
        print(f"  {name:<12} {row}")

    converter = tf.lite.TFLiteConverter.from_keras_model(model)
    if args.quantize:
        def representative():
            for i in range(min(200, len(xtr))):
                yield [to_float(xtr[i:i + 1])]
        converter.optimizations = [tf.lite.Optimize.DEFAULT]
        converter.representative_dataset = representative
        converter.target_spec.supported_ops = [tf.lite.OpsSet.TFLITE_BUILTINS_INT8]
        # Input scale ~2/255, zero point ~128: the raw pixel tflite_classifier.cc writes for
        # uint8 tensors then means the same as p/127.5 - 1 for the float model.
        converter.inference_input_type = tf.uint8
        converter.inference_output_type = tf.uint8
    tflite_model = converter.convert()

    os.makedirs(args.out, exist_ok=True)
    model_path = os.path.join(args.out, "optisort_materials.tflite")
    labels_path = os.path.join(args.out, "labels.txt")
    with open(model_path, "wb") as fh:
        fh.write(tflite_model)
    with open(labels_path, "w") as fh:
        for i, name in enumerate(classes):
            fh.write(f"{i} {name}\n")

    # Sanity check with the TFLite interpreter, the way the target will run it.
    interp = tf.lite.Interpreter(model_path=model_path)
    interp.allocate_tensors()
    inp = interp.get_input_details()[0]
    outp = interp.get_output_details()[0]
    hits = 0
    for i in range(len(xva)):
        x = xva[i:i + 1] if inp["dtype"] == np.uint8 else to_float(xva[i:i + 1])
        interp.set_tensor(inp["index"], x.astype(inp["dtype"]))
        interp.invoke()
        hits += int(interp.get_tensor(outp["index"])[0].argmax() == yva[i])
    print(f"tflite check: {hits}/{len(xva)} correct, input {inp['shape'].tolist()} {inp['dtype'].__name__}")
    print(f"\nwrote {model_path} ({len(tflite_model) / 1024:.0f} KiB) and {labels_path}")
    print("on the target: qnx_sorter_rt --camera 1 "
          f"--tflite-model {os.path.basename(model_path)} --tflite-labels labels.txt")


if __name__ == "__main__":
    main()

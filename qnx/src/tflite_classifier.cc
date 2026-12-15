/*
 * QNX-OptiSort XR — TensorFlow Lite material classifier for the on-target vision.
 *
 * Uses the TensorFlow Lite port for QNX from https://github.com/qnx-ports/build-files
 * (ports/tensorflow), built the same way as https://gitlab.com/qnx/projects/ai-camera-app.
 * Compiled only with `make qnx TFLITE_DIR=...` (see qnx/Makefile); otherwise the stub at the
 * bottom keeps the pixel classifier.
 *
 * The model runs on the crop of each blob the pixel segmenter found, on the vision thread
 * (SCHED_RR 30), so it can never delay the prio-63 actuator thread.
 */
#include "tflite_classifier.h"

#ifdef HAVE_TFLITE

#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <memory>
#include <string>
#include <vector>

#include "tensorflow/lite/interpreter.h"
#include "tensorflow/lite/kernels/register.h"
#include "tensorflow/lite/model.h"

extern "C" {
#include "vision.h"
}

namespace {

std::unique_ptr<tflite::FlatBufferModel> g_model;
std::unique_ptr<tflite::Interpreter>     g_interp;
std::vector<std::string>                 g_labels;
std::vector<int>                         g_label_nozzle;

int nozzle_for_label(std::string l) {
    std::transform(l.begin(), l.end(), l.begin(), [](unsigned char c) { return (char)std::tolower(c); });
    auto has = [&](const char *k) { return l.find(k) != std::string::npos; };
    if (has("batt") || has("li-ion") || has("lithium") || has("hazard")) return 3;
    if (has("metal") || has("alumin") || has("steel") || has("tin") || has("can")) return 1;
    if (has("plastic") || has("pet") || has("bottle") || has("polymer")) return 2;
    return 0;
}

const char *material_for_nozzle(int n) {
    return n == 1 ? "METAL" : n == 2 ? "PLASTIC" : n == 3 ? "HAZARD" : "UNKNOWN";
}

bool classify(const uint8_t *rgba, int w, int h, int x0, int y0, int x1, int y1,
              char *material, size_t material_sz, int *nozzle, double *confidence) {
    if (!g_interp) return false;
    TfLiteTensor *in = g_interp->tensor(g_interp->inputs()[0]);
    if (!in || in->dims->size != 4 || in->dims->data[3] != 3) return false;
    const int ih = in->dims->data[1], iw = in->dims->data[2];

    /* Crop the blob with 15 % padding, then nearest-neighbour resize into the input tensor. */
    int bw = std::max(1, x1 - x0), bh = std::max(1, y1 - y0);
    int pad_x = bw * 15 / 100, pad_y = bh * 15 / 100;
    int cx0 = std::max(0, x0 - pad_x), cy0 = std::max(0, y0 - pad_y);
    int cx1 = std::min(w, x1 + pad_x), cy1 = std::min(h, y1 + pad_y);
    int cw = std::max(1, cx1 - cx0), ch = std::max(1, cy1 - cy0);

    for (int y = 0; y < ih; y++) {
        int sy = cy0 + y * ch / ih;
        for (int x = 0; x < iw; x++) {
            int sx = cx0 + x * cw / iw;
            const uint8_t *p = rgba + (sy * w + sx) * 4;
            for (int c = 0; c < 3; c++) {
                size_t idx = ((size_t)y * iw + x) * 3 + c;
                if (in->type == kTfLiteUInt8) {
                    in->data.uint8[idx] = p[c];
                } else if (in->type == kTfLiteInt8) {
                    in->data.int8[idx] = (int8_t)((int)p[c] - 128);
                } else if (in->type == kTfLiteFloat32) {
                    in->data.f[idx] = (float)p[c] / 127.5f - 1.0f; /* MobileNet / Teachable Machine range */
                } else {
                    return false;
                }
            }
        }
    }
    if (g_interp->Invoke() != kTfLiteOk) return false;

    TfLiteTensor *out = g_interp->tensor(g_interp->outputs()[0]);
    int n = out->dims->data[out->dims->size - 1];
    int best = -1;
    double best_score = -1e9;
    for (int i = 0; i < n; i++) {
        double s;
        if (out->type == kTfLiteFloat32) s = out->data.f[i];
        else if (out->type == kTfLiteUInt8) s = (out->data.uint8[i] - out->params.zero_point) * out->params.scale;
        else if (out->type == kTfLiteInt8) s = (out->data.int8[i] - out->params.zero_point) * out->params.scale;
        else return false;
        if (s > best_score) { best_score = s; best = i; }
    }
    if (best < 0 || best >= (int)g_label_nozzle.size() || g_label_nozzle[best] == 0) return false;
    *nozzle = g_label_nozzle[best];
    *confidence = std::max(0.0, std::min(1.0, best_score));
    std::snprintf(material, material_sz, "%s", material_for_nozzle(*nozzle));
    return true;
}

} // namespace

extern "C" int tflite_classifier_init(const char *model_path, const char *labels_path) {
    std::ifstream lf(labels_path ? labels_path : "");
    std::string line;
    while (std::getline(lf, line)) {
        while (!line.empty() && (line.back() == '\r' || line.back() == ' ')) line.pop_back();
        size_t sp = line.find(' ');
        if (sp != std::string::npos && sp > 0 && std::all_of(line.begin(), line.begin() + (long)sp, ::isdigit)) {
            line = line.substr(sp + 1); /* "0 Metal" -> "Metal" */
        }
        g_labels.push_back(line);
        g_label_nozzle.push_back(nozzle_for_label(line));
    }
    if (g_labels.empty()) {
        std::fprintf(stderr, "[tflite] no labels in %s\n", labels_path ? labels_path : "(null)");
        return -1;
    }
    g_model = tflite::FlatBufferModel::BuildFromFile(model_path);
    if (!g_model) {
        std::fprintf(stderr, "[tflite] cannot load %s\n", model_path);
        return -1;
    }
    tflite::ops::builtin::BuiltinOpResolver resolver;
    tflite::InterpreterBuilder(*g_model, resolver)(&g_interp);
    if (!g_interp || g_interp->AllocateTensors() != kTfLiteOk) {
        std::fprintf(stderr, "[tflite] cannot build interpreter\n");
        g_interp.reset();
        return -1;
    }
    g_interp->SetNumThreads(1);
    vision_set_classifier(classify, "tflite");
    std::printf("[tflite] %s loaded, %zu labels:", model_path, g_labels.size());
    for (size_t i = 0; i < g_labels.size(); i++) {
        std::printf(" %s->%s", g_labels[i].c_str(), material_for_nozzle(g_label_nozzle[i]));
    }
    std::printf("\n");
    return 0;
}

#endif /* HAVE_TFLITE (the build without it links tflite_stub.c instead) */

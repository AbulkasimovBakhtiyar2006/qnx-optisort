#ifndef OPTISORT_TFLITE_CLASSIFIER_H
#define OPTISORT_TFLITE_CLASSIFIER_H

#ifdef __cplusplus
extern "C" {
#endif

/* Loads an image-classification .tflite model (input [1,H,W,3] uint8 or float32, output [1,N])
 * plus a labels file (one label per line, optional "<index> " prefix as exported by
 * Teachable Machine) and installs it as the vision classifier. Labels are mapped to nozzles by
 * keyword: metal/can/alumin/steel/tin -> 1 METAL, plastic/pet/bottle/polymer -> 2 PLASTIC,
 * batt/li-ion/lithium/hazard -> 3 HAZARD. Anything else falls back to the pixel classifier.
 * Returns 0 on success, -1 on error or when built without TensorFlow Lite. */
int tflite_classifier_init(const char *model_path, const char *labels_path);

#ifdef __cplusplus
}
#endif

#endif

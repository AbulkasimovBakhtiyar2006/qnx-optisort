/* Linked instead of tflite_classifier.cc when the controller is built without TensorFlow Lite. */
#include <stdio.h>

#include "tflite_classifier.h"

int tflite_classifier_init(const char *model_path, const char *labels_path) {
    (void)model_path;
    (void)labels_path;
    fprintf(stderr, "[tflite] built without TensorFlow Lite (make -C qnx qnx TFLITE_SRC=... TFLITE_BUILD=...)\n");
    return -1;
}

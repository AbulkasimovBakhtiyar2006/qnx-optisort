# Test suite for the OptiSort controller, vision port and bridge.
#   make -C tests            run everything (fails on the first failing target)
#   make -C tests parity     C vision.c vs web/js/cv_pipeline.js on identical frames (needs node)
#   make -C tests controller host controller, plain and AddressSanitizer builds
#   make -C tests bridge     server/bridge_server.py (temp copy, random ports)
#   make -C tests eval       tools/eval_classifier.py
# CC selects the C compiler (default cc). Python 3.9+ standard library only.
PYTHON ?= python3
export PYTHONDONTWRITEBYTECODE := 1
export CC ?= cc
UT = $(PYTHON) -m unittest -v

.PHONY: all parity controller bridge eval
all: parity controller bridge eval

parity:
	cd $(CURDIR) && $(UT) test_vision_parity

controller:
	cd $(CURDIR) && $(UT) test_controller

bridge:
	cd $(CURDIR) && $(UT) test_bridge

eval:
	cd $(CURDIR) && $(UT) test_eval_classifier

#ifndef OPTISORT_CAMERA_QNX_H
#define OPTISORT_CAMERA_QNX_H

#include <stdbool.h>

/* Start streaming Sensor Framework camera `unit` into the vision mailbox.
 * belt_camera=false: free-standing camera (webcam on a desk), background from the frame border. */
int         camera_qnx_start(int unit, bool belt_camera);
void        camera_list_units(void);
bool        camera_qnx_available(void);
const char *camera_qnx_describe(void);

/* Parses one camera option (--cam-res, --cam-fps, --cam-mjpeg, --shutter, --iso, --ev).
 * Returns how many argv entries it consumed (0 = not ours). Call before camera_qnx_start. */
int         camera_qnx_parse_arg(int argc, char **argv, int i);
const char *camera_qnx_usage(void);

#endif

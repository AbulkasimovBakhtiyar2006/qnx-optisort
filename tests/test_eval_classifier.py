"""tools/eval_classifier.py on generated images. This tests the TOOL, not classifier accuracy."""
import json
import os
import random
import subprocess
import sys
import unittest

import common
import scenes

TOOL = os.path.join(common.ROOT, "tools", "eval_classifier.py")


def write_ppm(path, w, h, rgb_fn):
    with open(path, "wb") as f:
        f.write(b"P6\n# test\n%d %d\n255\n" % (w, h))
        f.write(bytes(v for y in range(h) for x in range(w) for v in rgb_fn(x, y)))


def crop(path, base, seed):
    """Tight 15 %-padded crop look: object 14x12 on belt colour."""
    rng = random.Random(seed)
    pad_x, pad_y = 2, 2

    def px(x, y):
        if pad_x <= x < 14 + pad_x and pad_y <= y < 12 + pad_y:
            return tuple(max(0, min(255, c + rng.randint(-5, 5))) for c in base)
        return scenes.BELT
    write_ppm(path, 14 + 2 * pad_x, 12 + 2 * pad_y, px)


class EvalTests(common.TempDirMixin, unittest.TestCase):
    def test_generated_dataset(self):
        d = self.make_tmp("optisort-evalds-")
        for cls, base, n in (("metal", scenes.METAL, 3), ("plastic", scenes.PLASTIC, 3), ("hazard", scenes.HAZARD, 4)):
            os.makedirs(os.path.join(d, cls))
            for i in range(n):
                crop(os.path.join(d, cls, "f%d.ppm" % i), base, i)
        os.makedirs(os.path.join(d, "unknown"))
        write_ppm(os.path.join(d, "unknown", "dark.ppm"), 20, 16, lambda x, y: scenes.BELT)  # nothing to find
        # a hazard-labelled image that is really plastic: must show up as a miss
        crop(os.path.join(d, "hazard", "mislabelled.ppm"), scenes.PLASTIC, 99)
        open(os.path.join(d, "metal", "broken.ppm"), "wb").write(b"P6\n1 1\n255\n")  # truncated
        env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")
        r = subprocess.run([sys.executable, TOOL, d, "--json"], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                           universal_newlines=True, env=env)
        self.assertEqual(r.returncode, 0, r.stderr)
        res = json.loads(r.stdout)
        self.assertIn("NOT real-world accuracy", res["disclaimer"])
        conf = res["confusion_rows_truth_cols_predicted"]
        self.assertEqual(conf["metal"]["metal"], 3)
        self.assertEqual(conf["plastic"]["plastic"], 3)
        self.assertEqual(conf["hazard"]["hazard"], 4)
        self.assertEqual(conf["hazard"]["plastic"], 1)
        self.assertEqual(conf["unknown"]["none"], 1)
        self.assertEqual(res["no_object_found"], 1)
        self.assertEqual(len(res["unreadable"]), 1)
        self.assertEqual(res["images"], 12)
        self.assertAlmostEqual(res["hazard_recall"], 4 / 5.0)
        self.assertAlmostEqual(res["per_class"]["plastic"]["precision"], 3 / 4.0)
        r = subprocess.run([sys.executable, TOOL, d], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                           universal_newlines=True, env=env)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("HAZARD RECALL", r.stdout)
        self.assertIn("NOT real-world accuracy", r.stdout)
        self.assertIn("Confusion matrix", r.stdout)


if __name__ == "__main__":
    unittest.main()

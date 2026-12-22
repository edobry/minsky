"""Runs in a short container of the agent image, as the worker, with the task tree at /mnt.

    python -IS - <pattern>...

Copies the named files that the project's install left in the image's own /testbed. The patterns are reviewed per case,
because an install can also leave copies of the removed code. Prints the copied names.
"""
import fnmatch
import json
import os
import shutil
import sys

done = []
for base, _, files in os.walk("/testbed"):
    for f in files:
        source = os.path.join(base, f)
        name = os.path.relpath(source, "/testbed")
        if os.path.islink(source) or not any(fnmatch.fnmatch(name, p) for p in sys.argv[1:]):
            continue
        target = os.path.join("/mnt", name)
        os.makedirs(os.path.dirname(target), mode=0o775, exist_ok=True)
        if os.path.lexists(target):
            sys.exit("would overwrite a case file")
        shutil.copyfile(source, target)
        os.chmod(target, 0o775 if os.access(source, os.X_OK) else 0o664)
        done.append(name)
print(json.dumps(sorted(done)))

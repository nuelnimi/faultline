#!/usr/bin/env python3
"""Boot a fixture VM, wait for its ground truth, pause it, copy its RAM.

The VM has no network and no disk. RAM is copied while the CPUs are stopped, so
the image is a single consistent instant. init_on_free=1 makes the kernel wipe
freed pages, which only serves to make the published samples compress well.

  tools/capture.py --kernel VMLINUZ --set headline --out samples/headline
"""
import argparse, hashlib, json, pathlib, socket, subprocess, sys, tempfile, time

ap = argparse.ArgumentParser()
ap.add_argument("--kernel", required=True)
ap.add_argument("--initramfs", default=".work/initramfs.gz")
ap.add_argument("--set", choices=["headline", "matrix", "none"], required=True)
ap.add_argument("--out", required=True, help="path prefix")
ap.add_argument("--mem", type=int, default=128, help="MiB")
ap.add_argument("--timeout", type=int, default=100)
a = ap.parse_args()

out = pathlib.Path(a.out).resolve()
out.parent.mkdir(parents=True, exist_ok=True)
raw = out.with_name(out.name + ".raw")
tmp = pathlib.Path(tempfile.mkdtemp(prefix="fl"))
serial, qmp = tmp / "serial.log", tmp / "qmp"
cmd = ["qemu-system-x86_64", "-machine", "pc", "-cpu", "qemu64", "-smp", "1",
       "-m", str(a.mem), "-display", "none", "-nic", "none", "-no-reboot",
       "-kernel", a.kernel, "-initrd", a.initramfs,
       "-append", f"console=ttyS0 rdinit=/init quiet panic=-1 init_on_free=1 fl.set={a.set}",
       "-serial", f"file:{serial}", "-qmp", f"unix:{qmp},server=on,wait=off"]
vm = subprocess.Popen(cmd)
try:
    deadline = time.time() + a.timeout
    while True:
        text = serial.read_text(errors="replace") if serial.exists() else ""
        if '"kind":"ready"' in text:
            break
        if vm.poll() is not None or time.time() > deadline:
            sys.exit(f"VM did not become ready; console tail:\n{text[-3000:]}")
        time.sleep(0.2)
    s = socket.socket(socket.AF_UNIX)
    s.connect(str(qmp))
    f = s.makefile("rw")

    def do(execute, **arguments):
        f.write(json.dumps({"execute": execute, "arguments": arguments}) + "\n")
        f.flush()
        while True:
            r = json.loads(f.readline())
            if "error" in r:
                sys.exit(f"QMP {execute}: {r['error']}")
            if "return" in r:
                return

    f.readline()
    do("qmp_capabilities")
    do("stop")
    do("pmemsave", val=0, size=a.mem << 20, filename=str(raw))
    do("quit")
    vm.wait(20)
finally:
    if vm.poll() is None:
        vm.kill()

truth = [json.loads(l.split("FL|", 1)[1]) for l in text.splitlines() if "FL|" in l]
errors = [t for t in truth if t["kind"] == "error"]
if errors:
    sys.exit(f"fixture reported errors: {errors}")
sha = hashlib.sha256(raw.read_bytes()).hexdigest()
out.with_name(out.name + ".truth.json").write_text(json.dumps(
    {"set": a.set, "image_sha256": sha, "mem_mib": a.mem,
     "acquisition": "QEMU stop + pmemsave (raw, CPUs paused)", "records": truth}, indent=1) + "\n")
print(raw.name, sha)

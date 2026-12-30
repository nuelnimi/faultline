"""Open an image through Volatility's own API and run FaultLine in process."""
import pathlib
import sys

import volatility3.plugins
import volatility3.symbols
from volatility3 import framework
from volatility3.framework import automagic, contexts, exceptions, plugins

ROOT = pathlib.Path(__file__).resolve().parent.parent
volatility3.plugins.__path__.insert(0, str(ROOT / "plugins"))
volatility3.symbols.__path__.insert(0, str(ROOT / "symbols"))
framework.import_files(volatility3.plugins, True)
from volatility3.plugins.linux.faultline import FaultLine  # noqa: E402


class Image:
    """An image plus an overlay of simulated damage. The file is never written."""

    def __init__(self, path):
        self.context = contexts.Context()
        self.context.config["automagic.LayerStacker.single_location"] = (
            pathlib.Path(path).resolve().as_uri()
        )
        magics = automagic.choose_automagic(automagic.available(self.context), FaultLine)
        plugin = plugins.construct_plugin(self.context, magics, FaultLine, "plugins", None, None)
        self.module = plugin.config["kernel"]
        kernel = self.context.modules[self.module]
        self.kernel_layer = self.context.layers[kernel.layer_name]
        self.base = self.context.layers[self.kernel_layer.config["memory_layer"]]
        self.patches, self.holes = {}, set()
        self._read, self._valid = self.base.read, self.base.is_valid
        self.base.read, self.base.is_valid = self._patched_read, self._patched_valid

    def graph(self, pages=False):
        return FaultLine.build_graph(self.context, self.module, pages)

    # -- damage ------------------------------------------------------------
    def physical(self, virtual):
        return self.kernel_layer.translate(virtual & self.kernel_layer.address_mask)[0]

    def overwrite(self, virtual, data):
        self.patches[self.physical(virtual)] = data

    def lose_page(self, virtual):
        self.holes.add(self.physical(virtual) >> 12)

    def repair(self):
        self.patches.clear()
        self.holes.clear()

    def _lost(self, offset, length):
        return any(p in self.holes for p in range(offset >> 12, (offset + max(length, 1) - 1 >> 12) + 1))

    def _patched_valid(self, offset, length=1):
        return self._valid(offset, length) and not (self.holes and self._lost(offset, length))

    def _patched_read(self, offset, length, pad=False):
        if self.holes and self._lost(offset, length) and not pad:
            raise exceptions.InvalidAddressException(self.base.name, offset, "simulated missing page")
        data = self._read(offset, length, pad)
        for at, new in self.patches.items():
            if at < offset + length and offset < at + len(new):
                data = bytearray(data)
                for i, byte in enumerate(new):
                    if offset <= at + i < offset + length:
                        data[at + i - offset] = byte
                data = bytes(data)
        return data


def edges(graph):
    """Every relationship a graph asserts, as comparable tuples."""
    out = set()
    for c in graph["contexts"]:
        a = c["address"]
        out |= {(a, "target", t["pid"]) for t in c["targets"]}
        out |= {(a, "range", r["start"], r["end"]) for r in c["ranges"]}
        # "unknown" is the absence of a claim about the mode, not a claim
        out |= {(a, "mode", r["start"], m) for r in c["ranges"] for m in r["modes"] if m != "unknown"}
        out |= {(a, "holder", h["pid"], h["fd"], h["file"]) for h in c["holders"]}
        out |= {(a, "in-flight", r["pid"], r["fd"]) for f in c["in_flight"] for r in f["receivers"]}
        out |= {(a, "waiter", w["thread"]["tid"], w["via"]) for w in c["waiters"] if w["thread"]}
        out |= {(a, "fault", f["thread"]["tid"], f["address"], f["state"]) for f in c["faults"] if f["thread"]}
    return out

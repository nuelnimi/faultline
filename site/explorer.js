{
  const data = window.FAULTLINE;
  const $ = (id) => document.getElementById(id);

  // Text always goes in as text: a result file may contain any process name.
  const el = (tag, props = {}, ...kids) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
      else if (v != null && v !== false) node.setAttribute(k, v);
    }
    node.append(...kids.filter((k) => k != null && k !== false));
    return node;
  };

  /* ---- explorer --------------------------------------------------------- */
  const CASES = [["headline", "Hidden handler"], ["matrix", "Six situations"], ["matrix-6.1", "Same six, older kernel"], ["negative", "Nothing to find"]];
  const SLEEP = { read: "read()", poll: "poll()", epoll: "epoll_wait()" };
  const MODE = { missing: "missing pages", wp: "write-protected pages", minor: "minor faults", unknown: "mode unknown" };
  const list = (v) => (Array.isArray(v) ? v : []);
  const who = (p) => (p ? `${p.comm} (${p.pid})` : "an unidentified thread");
  // Process names contain hyphens; keep them on one line.
  const whole = (text) => text.split(" ").flatMap((w, i) => [i ? " " : "", w.includes("-") ? el("span", { style: "white-space:nowrap" }, w) : w]);
  let result, chosen = 0, picked = null, animate = true;

  const show = (graph, key) => {
    result = graph; chosen = 0; picked = null; animate = true;
    for (const b of $("cases").children) b.setAttribute("aria-pressed", b.dataset.key === key);
    render();
  };

  // Supplied pages whose bytes survive only in the memory of a holder.
  const tracedTo = (c) => {
    const all = list(c.ranges).flatMap((r) => list(r.supplied)), by = new Map();
    for (const p of all) if (p.origin === "holder") for (const copy of list(p.copies)) {
      const owner = list(c.holders).find((h) => h.pid === copy.pid);
      if (owner) by.set(owner.pid, { owner, total: all.length, pages: [...(by.get(owner.pid)?.pages || []), { ...p, copy }] });
    }
    return [...by.values()];
  };

  // Everything in the picture that can be asked for its proof.
  const claims = (c) => [
    ...list(c.ranges).map((r) => ({ side: "left", kind: "range", raw: r, title: `${r.pages} pages registered, ${r.resident_pages ?? "?"} present`, detail: `${r.start} to ${r.end}`,
      say: `This memory belongs to ${list(c.targets).map(who).join(", ") || "an address space with no live task"}. Its ${list(r.modes).map((m) => MODE[m] || m).join(" and ")} are reported to the userfaultfd.` })),
    ...list(c.faults).map((f) => ({ side: "left", kind: "fault", raw: f, title: `${f.thread ? f.thread.comm : "Unidentified thread"} is frozen`, detail: `waiting for ${f.address}`,
      say: `${who(f.thread)}, thread ${f.thread?.tid ?? "unknown"}, touched ${f.address} and stopped. ${f.state === "read" ? "Someone has read this fault but not answered it." : "Nobody has read this fault yet."}` })),
    ...list(c.events).map((e) => ({ side: "left", kind: "event", raw: e, title: `${who(e.thread)} is blocked`, detail: `${e.event} event`, say: `The thread continues once the ${e.event} event is read.` })),
    ...list(c.holders).map((h) => {
      const w = list(c.waiters).find((x) => x.thread && x.thread.pid === h.pid);
      return { side: "right", kind: "holder", raw: { ...h, evidence: [...list(h.evidence), ...list(w?.evidence)] }, owner: h, title: h.waiting_via ? `Waiting for faults in ${SLEEP[h.waiting_via]}` : "Could answer faults", detail: `file descriptor ${h.fd}`,
        say: h.waiting_via ? `${who(h)} holds the descriptor and is asleep until the next fault arrives.` : `${who(h)} holds the descriptor, so it can answer faults. Nothing in the image shows it waiting for one.` };
    }),
    ...tracedTo(c).map((t) => ({ side: "right", kind: "holder", owner: t.owner, title: `Still has ${t.pages.length} of the ${t.total} page${t.total > 1 ? "s" : ""} supplied`, detail: "identical bytes, no other process",
      raw: { evidence: t.pages.map((p) => ({ field: `page ${p.address}`, at: p.address, value: p.copy.address })) },
      say: `Each page is byte for byte the same as one in ${who(t.owner)}’s own memory, and no process outside the holders has it.` })),
    ...list(c.in_flight).map((f) => ({ side: "right", kind: "in-flight", raw: f, title: "Inside an unread message", detail: list(f.receivers).map((r) => `${who(r)}, socket ${r.fd}`).join("; "),
      say: "The descriptor was sent over a Unix socket and never received. No process has it open, but whoever reads the message will control these faults." })),
  ];

  const render = () => {
    const contexts = list(result.contexts), c = contexts[chosen];
    $("contexts").replaceChildren(...(contexts.length > 1 ? contexts.map((x, i) => el("button", { type: "button", "aria-pressed": i === chosen, onclick: () => { chosen = i; picked = null; animate = true; render(); } }, list(x.targets)[0]?.comm || x.address)) : []));
    const unknowns = list(result.unknowns);
    $("unknowns").replaceChildren(...(unknowns.length ? [el("b", {}, `${unknowns.length} thing${unknowns.length > 1 ? "s" : ""} could not be read`), el("ul", {}, ...unknowns.map((u) => el("li", {}, `${u.what}: ${u.why}${u.address ? ` (${u.address})` : ""}`)))] : []));
    for (const id of ["left", "mid", "right", "proof"]) $(id).replaceChildren();
    $("links").replaceChildren();
    $("graph").hidden = $("proof").hidden = !c;
    $("graph").style.display = c ? "" : "none"; $("proof").style.display = c ? "" : "none";
    if (!c) {
      $("summary").textContent = "No process was using userfaultfd.";
      $("account").textContent = unknowns.length ? "Parts of the image could not be read, so this is not proof of absence." : `${result.tasks_examined} tasks examined on Linux ${result.kernel_release}. Ordinary programs are not flagged.`;
      return;
    }
    const a = c.accounting || {};
    $("summary").replaceChildren(...whole(`${c.summary}.`));
    $("account").textContent = a.complete
      ? "Every reference the kernel counts is explained, so no holder is missing from this picture."
      : `The kernel counts ${a.file_refs_kernel ?? "an unknown number of"} references to the descriptor and ${a.file_refs_found} were found, so this picture is incomplete.`;

    const all = claims(c);
    picked ??= Math.max(0, all.findIndex((x) => x.kind === "holder" || x.kind === "in-flight"));
    const row = (claim) => {
      const i = all.indexOf(claim), r = claim.raw;
      const bar = claim.kind === "range" && r.pages <= 32 && r.resident_pages != null && el("div", { class: "fill" }, ...Array.from({ length: r.pages }, (_, n) => el("i", { class: n < r.resident_pages ? "in" : "" })));
      return el("button", { type: "button", class: "item", "aria-pressed": i === picked, "data-i": i, onclick: () => { picked = i; animate = false; select(all); } }, claim.title, el("code", {}, claim.detail), bar);
    };
    const box = (name, sub, rows) => el("div", { class: "box" }, el("header", {}, el("b", {}, name), el("span", {}, sub)), ...rows);
    const target = list(c.targets)[0];
    $("left").append(box(target?.comm || "No live task", target ? `PID ${target.pid}` : "", all.filter((x) => x.side === "left").map(row)));
    $("mid").append(el("div", { class: "box" }, el("b", {}, "userfaultfd"), el("span", {}, "kernel object")));
    const people = new Map();
    for (const x of all.filter((y) => y.kind === "holder")) people.set(x.owner.pid, [...(people.get(x.owner.pid) || []), x]);
    for (const [pid, rows] of people) $("right").append(box(rows[0].owner.comm, pid === target?.pid ? `PID ${pid}, same process` : `PID ${pid}`, rows.map(row)));
    const flying = all.filter((x) => x.kind === "in-flight");
    if (flying.length) $("right").append(box("In transit", "", flying.map(row)));
    if (!people.size && !flying.length) $("right").append(box("No holder found", "", []));
    select(all);
  };

  const select = (all) => {
    for (const b of $("graph").querySelectorAll(".item")) b.setAttribute("aria-pressed", +b.dataset.i === picked);
    const claim = all[picked];
    if (claim) $("proof").replaceChildren(
      el("h4", {}, "The proof"), el("p", {}, claim.say),
      el("ol", {}, ...list(claim.raw.evidence).map((s, i) => el("li", { style: `--i:${i}` }, el("span", {}, s.field), el("span", { class: "at" }, `at ${s.at}`), el("em", { "aria-label": "contains" }, "→"), el("b", {}, s.value)))));
    connect();
  };

  const connect = () => {
    // The panel may still be growing into place, so measure in its own units.
    const svg = $("links"), scale = $("graph").getBoundingClientRect().width / $("graph").offsetWidth || 1;
    const measure = (node) => { const r = node.getBoundingClientRect(); return { left: r.left / scale, right: r.right / scale, top: r.top / scale, bottom: r.bottom / scale, width: r.width / scale, height: r.height / scale }; };
    const frame = measure($("graph")), hub = $("mid").firstElementChild && measure($("mid").firstElementChild);
    if (!hub) return;
    const stacked = matchMedia("(max-width: 760px)").matches;
    const paths = [...$("graph").querySelectorAll(".item")].map((item) => {
      const left = item.closest(".col").id === "left", b = measure(stacked ? item.closest(".box") : item);
      let d;
      if (stacked) {
        const x = b.left + b.width / 2 - frame.left, hx = hub.left + hub.width / 2 - frame.left;
        d = left ? `M${x} ${b.bottom - frame.top}L${hx} ${hub.top - frame.top}` : `M${hx} ${hub.bottom - frame.top}L${x} ${b.top - frame.top}`;
      } else {
        const x1 = (left ? b.right : hub.right) - frame.left, x2 = (left ? hub.left : b.left) - frame.left;
        const by = b.top + b.height / 2 - frame.top, hy = hub.top + hub.height / 2 - frame.top, m = (x1 + x2) / 2;
        d = `M${x1} ${left ? by : hy}C${m} ${left ? by : hy} ${m} ${left ? hy : by} ${x2} ${left ? hy : by}`;
      }
      const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
      p.setAttribute("d", d); p.setAttribute("pathLength", "1");
      p.setAttribute("class", `${+item.dataset.i === picked ? "sel" : ""} ${animate ? "draw" : ""}`);
      return p;
    });
    paths.sort((a, b) => a.classList.contains("sel") - b.classList.contains("sel"));
    svg.replaceChildren(...paths);
  };
  const graphSize = new ResizeObserver(() => { animate = false; connect(); });

  $("cases").append(...CASES.map(([key, name]) => el("button", { type: "button", "data-key": key, onclick: () => { $("note").textContent = ""; show(data.cases[key], key); } }, name)));
  show(data.cases.headline, "headline");
  graphSize.observe($("graph"));

  /* ---- the visitor's own result ------------------------------------------ */
  const load = async (file) => {
    const note = $("note");
    if (!file) return;
    try {
      const graph = JSON.parse(await file.text());
      if (graph?.schema !== "faultline/1" || !Array.isArray(graph.contexts)) throw 0;
      show(graph, null);
      note.textContent = `Showing ${file.name}. It was read here in your browser and not uploaded.`;
    } catch {
      note.textContent = `${file.name} isn’t a FaultLine result. Run the plugin with --graph and choose the faultline.json it writes.`;
    }
    $("explore").scrollIntoView({ behavior: "smooth" });
  };
  $("file").addEventListener("change", (e) => { load(e.target.files[0]); e.target.value = ""; });
  const drop = $("drop");
  addEventListener("dragover", (e) => { e.preventDefault(); drop.hidden = false; });
  addEventListener("dragleave", (e) => { if (!e.relatedTarget) drop.hidden = true; });
  addEventListener("drop", (e) => { e.preventDefault(); drop.hidden = true; load(e.dataTransfer.files[0]); });

  for (const b of document.querySelectorAll(".cmd button")) b.addEventListener("click", async () => {
    const code = b.previousElementSibling;
    try { await navigator.clipboard.writeText(code.textContent); b.textContent = "Copied"; }
    catch { getSelection().selectAllChildren(code); b.textContent = "Selected"; }
    setTimeout(() => { b.textContent = "Copy"; }, 1600);
  });

  /* ---- supplied pages: the same bytes, read from two processes ------------ */
  const head = data.cases.headline.contexts[0], traced = tracedTo(head)[0];
  if (traced) {
    const page = traced.pages[0], raw = data.bytes[page.address].match(/../g).map((h) => parseInt(h, 16));
    const words = raw.slice(0, raw.indexOf(0)).map((b) => String.fromCharCode(b)).join("");
    const rest = raw.slice(raw.indexOf(0), 136).map((b) => b.toString(16).padStart(2, "0")).join(" ");
    for (const [id, p, at] of [["fed-a", head.targets[0], page.address], ["fed-b", traced.owner, page.copy.address]]) {
      $(id).textContent = who(p); $(`${id}-at`).textContent = at;
      $(`${id}-bytes`).replaceChildren(el("b", {}, words), "\n", el("span", {}, `${rest} …`));
    }
    $("same").textContent = "All 4,096 bytes match, and no other process has them";
  }

  /* ---- damage: recorded answers ------------------------------------------- */
  const answer = (i) => {
    const d = data.damage[i];
    [...$("picks").children].forEach((b, n) => b.setAttribute("aria-pressed", n === i));
    $("answer").replaceChildren(el("div", {}, el("h3", {}, ...whole(d.verdict)), d.summaries.length > 0 && el("p", {}, ...whole(`${d.summaries[0]}.`))),
      el("ul", {}, ...d.unknowns.slice(0, 3).map((u) => el("li", {}, u)), d.unknowns.length > 3 && el("li", {}, `and ${d.unknowns.length - 3} more`)));
    dispatchEvent(new CustomEvent("answered"));
  };
  $("picks").append(...data.damage.map((d, i) => el("button", { type: "button", onclick: () => answer(i) }, el("b", {}, d.title), el("span", {}, d.detail))));
  answer(1);

  $("figures").append(...[
    ["131", "facts compared with what the running kernel reported. None missed, none false."],
    ["841", "attacks on the evidence. It never crashed, never blamed the wrong process and never hid a loss."],
    ["2", "kernels, Linux 6.1 and 6.12, that arrange these structures differently."],
  ].map(([n, text]) => el("div", {}, el("dt", {}, n), el("dd", {}, text))));

  /* ---- the recorded run ---------------------------------------------------- */
  const term = $("term"), out = $("lines");
  let playing = 0;
  const stop = () => { playing++; if (!term.hidden) { term.classList.add("gone"); term.hidden = true; animate = true; render(); dispatchEvent(new CustomEvent("shown")); } };
  const play = async () => {
    show(data.cases.headline, "headline");
    const run = ++playing, wait = (ms) => new Promise((ok) => setTimeout(ok, ms)), c = head;
    const holder = c.holders[0], fault = c.faults[0], range = c.ranges[0], a = c.accounting;
    out.replaceChildren(); term.hidden = false;
    const command = el("span", {}); out.append(el("u", {}, "$ "), command, "\n\n");
    for (const ch of "vol -f headline.raw linux.faultline.FaultLine --pages") { if (run !== playing) return; command.append(ch); await wait(13); }
    await wait(350);
    for (const [role, text] of [
      ["target", `${who(c.targets[0])} owns the registered memory`],
      ["range", `${range.start}, ${range.resident_pages} of ${range.pages} pages present`],
      ["page", `same bytes in ${who(holder)}, and in no process outside its holders`],
      ["holder", `${who(holder)}, fd ${holder.fd}, waiting for faults in read()`],
      ["fault", `${fault.thread.comm} frozen at ${fault.address}`],
      ["check", `complete, ${a.file_refs_found + a.context_refs_found} of ${a.file_refs_kernel + a.context_refs_kernel} references explained`],
    ]) { if (run !== playing) return; out.append(el("b", {}, role.padEnd(9)), text, "\n"); await wait(300); }
    await wait(1100);
    if (run === playing) stop();
  };
  term.addEventListener("click", stop);
  $("replay").addEventListener("click", play);
  window.playRun = play;
}

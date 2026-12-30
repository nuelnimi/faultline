{
  const data = window.FAULTLINE;
  const $ = (id) => document.getElementById(id);
  const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;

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

  /* ---- opening ---------------------------------------------------------- */
  let seen = false;
  try { seen = sessionStorage.getItem("faultline-opened"); sessionStorage.setItem("faultline-opened", "1"); } catch {}
  const opens = !calm && !seen && !location.hash && scrollY < 40;
  if (opens) {
    const words = () => el("span", {}, el("i", { style: "font-style:normal" }, "FAULT"), el("i", { style: "font-style:normal" }, "LINE"));
    const cover = el("div", { class: "opening", "aria-hidden": "true" }, el("div", { class: "a" }, words()), el("div", { class: "b" }, words()));
    cover.insertAdjacentHTML("beforeend", '<svg viewBox="0 0 100 100" preserveAspectRatio="none"><path pathLength="1" d="M55 0L48 38L52 58L45 100"/></svg>');
    document.body.append(cover);
    const open = () => { cover.classList.add("open"); setTimeout(() => cover.remove(), 1050); };
    const timer = setTimeout(open, 900);
    for (const type of ["pointerdown", "wheel", "keydown"]) addEventListener(type, () => { clearTimeout(timer); open(); }, { once: true, passive: true });
  }

  /* ---- hero: every 4 KiB page of the captured image, in order ------------ */
  const canvas = $("ram"), pen = canvas.getContext("2d"), callout = $("callout");
  const pages = data.ram, evidence = data.evidence_pages;
  callout.textContent = `All the proof sits in ${evidence.length} of this machine’s ${pages.length.toLocaleString("en")} memory pages.`;
  callout.hidden = false;
  const anchor = evidence[evidence.length - 1];
  let grid;
  const layout = () => {
    const w = canvas.clientWidth, h = canvas.clientHeight, scale = Math.min(devicePixelRatio || 1, 2);
    canvas.width = w * scale; canvas.height = h * scale;
    pen.setTransform(scale, 0, 0, scale, 0, 0);
    // Of the row lengths that fill the screen, take one that puts the evidence
    // where it can be labelled.
    const ideal = Math.sqrt((pages.length * w) / h), goal = w > 760 ? 0.72 : 0.3;
    let cols = Math.ceil(ideal), best = 9;
    for (let c = Math.ceil(ideal); c < ideal * 1.12; c++) {
      const off = Math.abs((anchor % c) / c - goal);
      if (off < best) { best = off; cols = c; }
    }
    grid = { w, h, cols, size: w / cols, tall: h / Math.ceil(pages.length / cols) };
    const x = (anchor % cols) * grid.size + grid.size / 2, y = Math.floor(anchor / cols) * grid.tall;
    const left = Math.min(Math.max(16, x - 14), w - 256);
    callout.style.left = `${left}px`;
    callout.style.setProperty("--x", `${x - left}px`);
    callout.style.top = `${y + 52}px`;
  };
  const paint = (upTo, glow) => {
    const { w, h, cols, size, tall } = grid;
    pen.clearRect(0, 0, w, h);
    for (let level = 0; level < 16; level++) {
      pen.fillStyle = level ? `rgb(245 244 241 / ${0.1 + level * 0.036})` : "rgb(245 244 241 / .05)";
      const dot = level ? size * (0.42 + level * 0.025) : size * 0.3, digit = level.toString(16);
      for (let i = pages.indexOf(digit); i >= 0 && i < upTo; i = pages.indexOf(digit, i + 1))
        pen.fillRect((i % cols) * size, Math.floor(i / cols) * tall, dot, dot);
    }
    if (upTo < pages.length) {
      pen.fillStyle = "rgb(255 90 54 / .8)";
      pen.fillRect(0, Math.floor(upTo / cols) * tall, w, 1.5);
    }
    if (!glow) return;
    pen.fillStyle = "#ff5a36"; pen.shadowColor = "#ff5a36"; pen.shadowBlur = 22 * glow;
    const r = Math.max(size, 5) * (0.6 + glow * 0.7);
    for (const i of evidence) pen.fillRect((i % cols) * size + size / 2 - r / 2, Math.floor(i / cols) * tall + size / 2 - r / 2, r, r);
    pen.shadowBlur = 0;
  };
  layout();
  let settled = calm || seen;
  const finish = () => { settled = true; paint(pages.length, 1); callout.classList.add("on"); };
  if (settled) finish();
  else {
    const start = performance.now() + (opens ? 950 : 0);
    const frame = (now) => {
      if (settled) return;
      const t = Math.max(0, (now - start) / 1700), read = Math.min(1, t);
      const glow = Math.min(1, Math.max(0, (t - 1) * 2.5));
      paint(Math.floor((1 - (1 - read) ** 2) * pages.length), glow);
      glow >= 1 ? finish() : requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }
  const heroSize = new ResizeObserver(() => { layout(); if (settled) paint(pages.length, 1); });
  heroSize.observe(canvas);

  /* ---- scroll: story steps, lit text, dock ------------------------------ */
  $("pages").append(...Array.from({ length: 16 }, () => el("i")));
  const story = $("story"), stage = story.firstElementChild;
  const captions = [...stage.querySelectorAll(".caption")], ticks = [...stage.querySelectorAll(".ticks i")];
  const lit = $("lit");
  lit.replaceChildren(...lit.textContent.split(" ").flatMap((word) => [el("span", {}, word), " "]));
  const words = [...lit.querySelectorAll("span")];
  const links = [...document.querySelectorAll(".dock a")], pill = document.querySelector(".pill");
  const sections = links.map((a) => document.querySelector(a.getAttribute("href")));
  let step = -1, here = -2, queued = false;
  const onScroll = () => {
    queued = false;
    const box = story.getBoundingClientRect(), room = box.height - innerHeight;
    const next = Math.min(3, Math.max(0, Math.floor((-box.top / room) * 4)));
    if (next !== step) {
      step = next; stage.dataset.step = step;
      captions.forEach((c, i) => { c.classList.toggle("now", i === step); c.classList.toggle("past", i < step); c.setAttribute("aria-hidden", i !== step); });
      ticks.forEach((t, i) => t.classList.toggle("now", i === step));
    }
    const top = lit.getBoundingClientRect().top, amount = (innerHeight * 0.85 - top) / (innerHeight * 0.55);
    words.forEach((w, i) => w.classList.toggle("on", calm || i / words.length < amount));
    let now = -1;
    sections.forEach((s, i) => { if (s.getBoundingClientRect().top < innerHeight * 0.5) now = i; });
    if (now !== here) {
      here = now;
      links.forEach((a, i) => { a.classList.toggle("now", i === now); i === now ? a.setAttribute("aria-current", "true") : a.removeAttribute("aria-current"); });
      placePill();
    }
  };
  const placePill = () => {
    const a = links[here];
    pill.style.width = a ? `${a.offsetWidth}px` : "0";
    if (a) pill.style.transform = `translateX(${a.offsetLeft}px)`;
  };
  addEventListener("scroll", () => { if (!queued) { queued = true; requestAnimationFrame(onScroll); } }, { passive: true });
  addEventListener("resize", () => { onScroll(); placePill(); });
  document.fonts?.ready.then(placePill);
  onScroll();

  const revealed = new IntersectionObserver((entries) => entries.forEach((e) => { if (e.isIntersecting) { e.target.classList.add("on"); revealed.unobserve(e.target); } }), { threshold: 0.4 });
  for (const h of document.querySelectorAll(".reveal")) {
    h.replaceChildren(...h.textContent.split(" ").map((w, i, all) => el("span", { style: `--i:${i}` }, w + (i < all.length - 1 ? " " : ""))));
    revealed.observe(h);
  }

  /* ---- explorer --------------------------------------------------------- */
  const CASES = [["headline", "Hidden handler"], ["matrix", "Six situations"], ["matrix-6.1", "Same six, older kernel"], ["negative", "Nothing to find"]];
  const SLEEP = { read: "read()", poll: "poll()", epoll: "epoll_wait()" };
  const MODE = { missing: "missing pages", wp: "write-protected pages", minor: "minor faults", unknown: "mode unknown" };
  const list = (v) => (Array.isArray(v) ? v : []);
  const who = (p) => (p ? `${p.comm} (${p.pid})` : "an unidentified thread");
  let result, chosen = 0, picked = null, animate = true;

  const show = (graph, key) => {
    result = graph; chosen = 0; picked = null; animate = true;
    for (const b of $("cases").children) b.setAttribute("aria-pressed", b.dataset.key === key);
    render();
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
    $("summary").textContent = `${c.summary}.`;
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
    const svg = $("links"), frame = $("graph").getBoundingClientRect(), hub = $("mid").firstElementChild?.getBoundingClientRect();
    if (!hub) return;
    const stacked = matchMedia("(max-width: 760px)").matches;
    const paths = [...$("graph").querySelectorAll(".item")].map((item) => {
      const left = item.closest(".col").id === "left", b = (stacked ? item.closest(".box") : item).getBoundingClientRect();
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
    $("explore").scrollIntoView();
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
}

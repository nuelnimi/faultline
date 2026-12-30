{
  const { gsap, ScrollTrigger, Lenis } = V, $ = (id) => document.getElementById(id);
  gsap.registerPlugin(ScrollTrigger);
  const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let world = { at: {}, on: false, draw() {}, start() {}, poke() {}, over: () => false };
  try { world = makeWorld($("world"), calm); } catch (e) { console.warn("FaultLine: no 3D scene here", e); }
  // The scroll moves `at`. The scene shows it, or the closing pose at the footer.
  const at = { ...world.at };

  /* ---- smooth scrolling ------------------------------------------------- */
  let lenis;
  if (!calm) {
    lenis = new Lenis({ lerp: 0.09, anchors: true });
    lenis.on("scroll", ScrollTrigger.update);
    gsap.ticker.add((t) => lenis.raf(t * 1000)); gsap.ticker.lagSmoothing(0);
  }

  /* ---- words that arrive out of a blur ----------------------------------- */
  const letters = (node, text = node.textContent) => {
    node.setAttribute("aria-label", text); if (!/^H\d$/.test(node.tagName)) node.setAttribute("role", "text");
    node.replaceChildren(...text.split(" ").flatMap((word, i) => {
      const w = document.createElement("span"); w.style.cssText = "display:inline-block;white-space:nowrap"; w.ariaHidden = "true";
      w.append(...[...word].map((c) => Object.assign(document.createElement("i"), { textContent: c })));
      return i ? [" ", w] : [w];
    }));
    return node.querySelectorAll("i");
  };
  const BLUR = { opacity: 0, filter: "blur(16px)", yPercent: 42 }, CLEAR = { opacity: 1, filter: "blur(0px)", yPercent: 0, duration: 0.9, ease: "power3.out", stagger: 0.022 };
  if (!calm) {
    const first = document.querySelector(".say");
    gsap.fromTo(letters(first), BLUR, { ...CLEAR, delay: 0.15 });
    gsap.fromTo(".lede > *", { opacity: 0, filter: "blur(10px)", y: 24 }, { opacity: 1, filter: "blur(0px)", y: 0, duration: 1.1, ease: "power3.out", stagger: 0.12, delay: 0.75 });
    const swap = $("swap"), words = ["reads?", "trusts?", "remembers?", "sees?"]; let n = 0;
    gsap.fromTo(letters(swap), BLUR, { ...CLEAR, delay: 0.6 });
    const next = () => {
      gsap.to(swap.querySelectorAll("i"), { opacity: 0, filter: "blur(16px)", yPercent: -42, duration: 0.45, ease: "power2.in", stagger: 0.018, onComplete: () => {
        gsap.fromTo(letters(swap, words[(n = (n + 1) % words.length)]), BLUR, { ...CLEAR, stagger: 0.035 }); gsap.delayedCall(2.9, next);
      } });
    };
    gsap.delayedCall(3.4, next);
    for (const h of document.querySelectorAll("[data-blur]")) gsap.fromTo(letters(h), BLUR, { ...CLEAR, scrollTrigger: { trigger: h, start: "top 86%", once: true } });
    for (const box of document.querySelectorAll(".figures div, .run li, .picks button, .answer")) gsap.from(box, { y: 60, opacity: 0, duration: 1.1, ease: "power3.out", scrollTrigger: { trigger: box, start: "top 94%", once: true } });
    addEventListener("answered", () => gsap.from("#answer > *, #answer li", { opacity: 0, y: 14, filter: "blur(8px)", duration: 0.6, stagger: 0.06, ease: "power3.out" }));
    addEventListener("shown", () => gsap.from("#case > *", { opacity: 0, filter: "blur(12px)", y: 20, duration: 0.9, stagger: 0.07, ease: "power3.out", clearProps: "all" }));
    gsap.from("#frame", { scale: 0.9, y: 90, borderRadius: 80, ease: "none", scrollTrigger: { trigger: "#frame", start: "top bottom", end: "top 25%", scrub: 0.8 } });
    ScrollTrigger.create({ trigger: "#frame", start: "top 45%", once: true, onEnter: () => playRun() });
    gsap.from(".sheet", { scale: 0.94, transformOrigin: "50% 0", ease: "none", scrollTrigger: { trigger: ".sheet", start: "top bottom", end: "top 20%", scrub: true } });
    // The handler's copy lies over the program's page until the bytes agree.
    const wide = matchMedia("(min-width: 861px)").matches;
    gsap.timeline({ scrollTrigger: { trigger: "#match", start: "top 88%", end: "top 28%", scrub: 0.8 } })
      .from("#match .coral", wide ? { xPercent: 70, rotate: 9, opacity: 0, ease: "power2.out" } : { y: 120, opacity: 0 }, 0)
      .from("#match .blue", wide ? { xPercent: -30, rotate: -4, opacity: 0, ease: "power2.out" } : { y: 60, opacity: 0 }, 0)
      .from("#same", { scale: 0.6, opacity: 0, filter: "blur(10px)", duration: 0.3, ease: "back.out(2)" }, 0.45);
    for (const dt of document.querySelectorAll(".figures dt")) { const end = +dt.textContent, o = { v: 0 }; gsap.to(o, { v: end, duration: 1.5, ease: "power3.out", onUpdate: () => { dt.textContent = Math.round(o.v); }, scrollTrigger: { trigger: dt, start: "top 90%", once: true } }); }
  }

  /* ---- the ground, driven by the scroll ---------------------------------- */
  const caps = gsap.utils.toArray(".caption"), scrub = calm ? true : 1.1;
  if (calm) Object.assign(at, { rise: 1 }); else gsap.fromTo(at, { rise: 0 }, { rise: 1, duration: 2.4, ease: "power2.out", delay: 0.2 });
  const tl = gsap.timeline({ defaults: { ease: "power2.inOut" }, scrollTrigger: { trigger: "#story", start: "top bottom", end: "bottom bottom", scrub } });
  const cap = (i, from, to) => {
    tl.fromTo(caps[i], { opacity: 0, y: 46, filter: "blur(14px)" }, { opacity: 1, y: 0, filter: "blur(0px)", duration: 0.5, ease: "power2.out" }, from);
    if (to) tl.to(caps[i], { opacity: 0, y: -46, filter: "blur(14px)", duration: 0.4, ease: "power2.in" }, to);
  };
  tl.to(at, { x: 0, y: 4.6, z: 12.4, tx: 0, ty: 1.95, tz: 0.4, duration: 1.1 }, 0)
    .to(at, { rx: 0, rz: 1, duration: 1.1 }, 0).to(at, { trays: 1, duration: 0.8 }, 0.45)
    .to(at, { fill: 0.06, duration: 0.3 }, 1.1);
  cap(0, 0.95, 1.9);
  tl.to(at, { cord: 1, duration: 0.35 }, 2.1).to(at, { copy: 3, duration: 1.35, ease: "none" }, 2.2).to(at, { fill: 0.76, duration: 1.35, ease: "none" }, 2.42);
  cap(1, 2.15, 3.55);
  tl.to(at, { cord: 0, duration: 0.6 }, 3.85).to(at, { z: 11.4, y: 3.9, duration: 0.9 }, 3.7);
  cap(2, 3.8, 4.75);
  tl.to(at, { open: 0.85, slip: 0.22, shock: 1, duration: 1.5, ease: "power3.inOut" }, 4.9).to(at, { y: 6.2, z: 11, ty: 1.35, tz: 0.6, duration: 1.5 }, 4.9)
    .to(at, { under: 1, duration: 0.9 }, 5.6);
  cap(3, 5.15, 6.9);
  tl.to(at, { open: 2.3, slip: 0.5, y: 5.2, z: 10.2, ty: 0.3, rz: -2.4, duration: 1.1, ease: "power2.inOut" }, 7).to(at, { name: 1, duration: 0.3 }, 7)
    .fromTo(".name", { opacity: 0, filter: "blur(30px)", scale: 0.86 }, { opacity: 1, filter: "blur(0px)", scale: 1, duration: 0.6 }, 7.2)
    .fromTo(".name b:first-child", { x: "9vw", y: 0 }, { x: 0, y: "-3vh", duration: 0.9 }, 7.25).fromTo(".name b:last-child", { x: "-9vw", y: 0 }, { x: 0, y: "3vh", duration: 0.9 }, 7.25)
    .to({}, { duration: 0.3 }, 8.2);

  // The page covers the scene; it comes back for the ending.
  const HOME = { x: 0, y: 2.3, z: 10.5, tx: 0, ty: 1.55, tz: 0, open: 0.12, slip: 0.05, trays: 0, cord: 0, under: 0, name: 1, shock: 0.12, rx: 0, rz: 1.6, wave: 1, rise: 1 };
  const sheet = document.querySelector(".sheet");
  let home = false;
  gsap.ticker.add(() => Object.assign(world.at, at, home ? HOME : null));
  // Nothing is drawn while the page covers the scene.
  gsap.ticker.add(() => { const box = sheet.getBoundingClientRect(); home = box.bottom < innerHeight; world.on = home || box.top > 0; });

  world.start();
  addEventListener("click", (e) => { if (!e.target.closest("a, button, label, input") && world.on && world.over(e.clientX, e.clientY)) world.poke(); });

  /* ---- navigation --------------------------------------------------------- */
  const links = [...document.querySelectorAll(".dock a")], pill = document.querySelector(".pill"), targets = links.map((a) => document.querySelector(a.getAttribute("href")));
  let here = -2;
  const place = () => { const a = links[here]; pill.style.width = a ? `${a.offsetWidth}px` : "0"; if (a) pill.style.transform = `translateX(${a.offsetLeft}px)`; };
  const mark = () => {
    let now = -1; targets.forEach((s, i) => { if (s.getBoundingClientRect().top < innerHeight * 0.5) now = i; });
    if (now === here) return; here = now;
    links.forEach((a, i) => { a.classList.toggle("now", i === now); i === now ? a.setAttribute("aria-current", "true") : a.removeAttribute("aria-current"); }); place();
  };
  addEventListener("scroll", mark, { passive: true }); addEventListener("resize", place); mark();
  document.fonts?.ready.then(() => { place(); ScrollTrigger.refresh(); });
  new ResizeObserver(() => ScrollTrigger.refresh()).observe($("case"));

  /* ---- a cursor with a ghost ----------------------------------------------- */
  const ghost = document.querySelector(".ghost");
  if (!calm && matchMedia("(pointer: fine)").matches) {
    const dots = [...ghost.children].map((node, i) => ({ node, x: 0, y: 0, k: 0.32 / (1 + i * 0.55) })); let mx = 0, my = 0, big = 1, want = 1;
    addEventListener("pointermove", (e) => {
      if (!ghost.style.opacity) for (const d of dots) { d.x = e.clientX; d.y = e.clientY; }
      mx = e.clientX; my = e.clientY; ghost.style.opacity = 1; want = e.target.closest?.("a, button, label") ? 2.3 : 1;
    }, { passive: true });
    document.documentElement.addEventListener("pointerleave", () => { ghost.style.opacity = 0; });
    gsap.ticker.add(() => {
      big += (want - big) * 0.14; let px = mx, py = my;
      dots.forEach((d, i) => { d.x += (px - d.x) * d.k; d.y += (py - d.y) * d.k; px = d.x; py = d.y; d.node.style.transform = `translate(${d.x}px, ${d.y}px) scale(${big * (1 - i * 0.15)})`; d.node.style.opacity = 0.3 - i * 0.05; });
    });
  }
}

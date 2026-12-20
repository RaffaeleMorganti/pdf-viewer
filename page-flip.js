(function () {
  'use strict';

  // Cover mode option: 'hard' or 'soft'
  var coverMode = 'soft';
  var PAGE_MODE = 3;
  var PHASE1_MS = 230;
  var PHASE2_MS = 270;
  var CANCEL_MS = 180;
  var MAX_SNAP_DIM = 1800;
  var CORNER_SIZE = 96;
  var SIDE_GRIP_SIZE = 24;
  var GRIP_START_PX = 8;
  var DRAG_START_RATIO = 0.18;
  var CLICK_SUPPRESS_MS = 350;
  var REDUCED_MOTION = !!(window.matchMedia &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  var app = null;
  var eventBus = null;
  var op = null;
  var pendingGrip = null;
  var suppressClickUntil = 0;

  function duration(ms) {
    return REDUCED_MOTION ? 1 : ms;
  }

  function isPageMode() {
    return !!(app && app.pdfViewer && app.pdfViewer.scrollMode === PAGE_MODE);
  }

  function isSoftCover() {
    return coverMode === 'soft';
  }

  function getViewerContainer() {
    return document.getElementById('viewerContainer');
  }

  function getDisplayedPages() {
    var viewer = document.getElementById('viewer');
    if (!viewer) return [];
    return Array.prototype.slice.call(viewer.querySelectorAll('.page'));
  }

  function getPageCanvas(pageEl) {
    return pageEl.querySelector('.canvasWrapper canvas') || pageEl.querySelector('canvas');
  }

  function pageHasCanvas(pageEl) {
    var canvas = getPageCanvas(pageEl);
    return !!(canvas && canvas.width > 0 && canvas.height > 0);
  }

  function pageIsRendered(pageEl) {
    if (!pageHasCanvas(pageEl)) return false;
    var num = parseInt(pageEl.getAttribute('data-page-number'), 10);
    var constants = window.PDFViewerApplicationConstants;
    var rs = constants && constants.RenderingStates;
    var pageView = app.pdfViewer && app.pdfViewer.getPageView
      ? app.pdfViewer.getPageView(num - 1)
      : null;
    if (rs && pageView && typeof pageView.renderingState === 'number') {
      return pageView.renderingState === rs.FINISHED;
    }
    return !pageEl.classList.contains('loadingIcon') &&
      !pageEl.classList.contains('loading');
  }

  function captureItems() {
    var pages = getDisplayedPages();
    if (!pages.length) return null;
    var items = [];
    for (var i = 0; i < pages.length; i++) {
      var pageEl = pages[i];
      var canvas = getPageCanvas(pageEl);
      if (!canvas || canvas.width <= 0 || canvas.height <= 0) return null;
      var rect = pageEl.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) return null;
      items.push({
        canvas: canvas,
        rect: rect,
        pageNumber: parseInt(pageEl.getAttribute('data-page-number'), 10)
      });
    }
    items.sort(function (a, b) { return a.rect.left - b.rect.left; });
    return items;
  }

  function sameNumbers(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function sortedNumbers(items) {
    return items.map(function (item) { return item.pageNumber; })
      .sort(function (a, b) { return a - b; });
  }

  function createLayer() {
    var layer = document.createElement('div');
    layer.style.position = 'fixed';
    var container = getViewerContainer();
    var rect = container ? container.getBoundingClientRect()
      : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
    layer.style.left = rect.left + 'px';
    layer.style.top = rect.top + 'px';
    layer.style.width = rect.width + 'px';
    layer.style.height = rect.height + 'px';
    var bg = window.getComputedStyle(document.body).backgroundColor;
    if (bg && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)') {
      layer.style.backgroundColor = bg;
    }
    document.body.appendChild(layer);
    return { layer: layer, rect: rect };
  }

  function makeSnap(item, layerRect) {
    var rect = item.rect;
    var dpr = window.devicePixelRatio || 1;
    var resScale = Math.min(dpr, MAX_SNAP_DIM / rect.width, MAX_SNAP_DIM / rect.height);
    if (!(resScale > 0)) resScale = 1;

    var el = document.createElement('canvas');
    el.style.position = 'absolute';
    el.width = Math.max(1, Math.round(rect.width * resScale));
    el.height = Math.max(1, Math.round(rect.height * resScale));
    el.style.left = (rect.left - layerRect.left) + 'px';
    el.style.top = (rect.top - layerRect.top) + 'px';
    el.style.width = rect.width + 'px';
    el.style.height = rect.height + 'px';

    var ctx = el.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, el.width, el.height);
    try {
      ctx.drawImage(item.canvas, 0, 0, el.width, el.height);
    } catch (e) {
      // Keep the white fallback.
    }
    return el;
  }

  function setSnapTransform(el, origin, angle) {
    el.style.transformOrigin = origin;
    if (isSoftCover()) {
      el.style.transform = 'rotateY(' + angle + 'deg)';
    } else {
      el.style.transform = 'perspective(2400px) rotateY(' + angle + 'deg)';
    }
  }

  function createOp(oldItems, direction, startPage, fromDrag) {
    var made = createLayer();
    var oldEls = [];
    for (var i = 0; i < oldItems.length; i++) {
      var el = makeSnap(oldItems[i], made.rect);
      made.layer.appendChild(el);
      oldEls.push(el);
    }

    var softOverlay = null;
    var softTurningIndex = 0;
    var softTurningRect = null;
    var softDpr = window.devicePixelRatio || 1;
    var softOldSnap = null;
    if (isSoftCover()) {
      softTurningIndex = oldEls.length > 1
        ? (direction > 0 ? oldEls.length - 1 : 0)
        : 0;
      softTurningRect = oldItems[softTurningIndex] ? oldItems[softTurningIndex].rect : null;
      if (softTurningRect) {
        softOverlay = document.createElement('canvas');
        softOverlay.width = Math.max(1, Math.round(made.rect.width * softDpr));
        softOverlay.height = Math.max(1, Math.round(made.rect.height * softDpr));
        softOverlay.style.position = 'absolute';
        softOverlay.style.left = '0px';
        softOverlay.style.top = '0px';
        softOverlay.style.width = made.rect.width + 'px';
        softOverlay.style.height = made.rect.height + 'px';
        softOverlay.style.pointerEvents = 'none';
        softOverlay.style.zIndex = '5';
        made.layer.appendChild(softOverlay);
        softOldSnap = oldEls[softTurningIndex];
        if (softOldSnap) softOldSnap.style.display = 'none';
      }
    }

    return {
      layer: made.layer,
      layerRect: made.rect,
      direction: direction,
      oldItems: oldItems,
      oldEls: oldEls,
      oldNumbers: sortedNumbers(oldItems),
      oldCount: oldItems.length,
      startPage: startPage || 0,
      fromDrag: !!fromDrag,
      originYRatio: 0.5,
      newItems: null,
      newBuilt: false,
      underEls: [],
      downEls: [],
      progress: 0,
      mode: 'idle',
      raf: null,
      token: 0,
      navigating: false,
      navStarted: false,
      commitPending: false,
      reverting: false,
      awaitingPageChange: false,
      phase2Started: false,
      checkTimer: null,
      timeoutTimer: null,
      drag: null,
      softOverlay: softOverlay,
      softTurningIndex: softTurningIndex,
      softIncomingIndex: 0,
      softTurningRect: softTurningRect,
      softDpr: softDpr,
      softOldSnap: softOldSnap,
      softIncomingSnap: null,
      softBackSnap: null,
      softBehindSnap: null,
      softSideGrip: false,
      foldX: null,
      foldY: null
    };
  }

  function clearNewWaitTimers(currentOp) {
    if (!currentOp) return;
    if (currentOp.checkTimer) {
      clearInterval(currentOp.checkTimer);
      currentOp.checkTimer = null;
    }
    if (currentOp.timeoutTimer) {
      clearTimeout(currentOp.timeoutTimer);
      currentOp.timeoutTimer = null;
    }
  }

  function finishOp() {
    if (!op) return;
    if (op.raf) cancelAnimationFrame(op.raf);
    op.token++;
    clearNewWaitTimers(op);
    detachDragListeners();
    if (op.layer && op.layer.parentNode) {
      op.layer.parentNode.removeChild(op.layer);
    }
    op = null;
  }

  function clipPolygonHalf(poly, Mx, My, nx, ny, sign) {
    var out = [];
    var n = poly.length;
    if (n === 0) return out;
    for (var i = 0; i < n; i++) {
      var cur = poly[i];
      var prev = poly[(i + n - 1) % n];
      var fc = sign * ((cur.x - Mx) * nx + (cur.y - My) * ny);
      var fp = sign * ((prev.x - Mx) * nx + (prev.y - My) * ny);
      var curIn = fc >= -1e-9;
      var prevIn = fp >= -1e-9;
      if (curIn) {
        if (!prevIn) {
          out.push(segIntersectLine(prev, cur, Mx, My, nx, ny));
        }
        out.push({ x: cur.x, y: cur.y });
      } else {
        if (prevIn) {
          out.push(segIntersectLine(prev, cur, Mx, My, nx, ny));
        }
      }
    }
    return out;
  }

  function segIntersectLine(p1, p2, Mx, My, nx, ny) {
    var d1 = (p1.x - Mx) * nx + (p1.y - My) * ny;
    var d2 = (p2.x - Mx) * nx + (p2.y - My) * ny;
    var denom = d1 - d2;
    if (Math.abs(denom) < 1e-12) return { x: p1.x, y: p1.y };
    var t = d1 / denom;
    return { x: p1.x + (p2.x - p1.x) * t, y: p1.y + (p2.y - p1.y) * t };
  }

  function clipRectToHalfPlane(x0, y0, x1, y1, Mx, My, nx, ny, sign) {
    var poly = [
      { x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }
    ];
    return clipPolygonHalf(poly, Mx, My, nx, ny, sign);
  }

  function lineRectIntersections(Mx, My, nx, ny, x0, y0, x1, y1) {
    var corners = [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }];
    var res = [];
    for (var i = 0; i < 4; i++) {
      var a = corners[i];
      var b = corners[(i + 1) % 4];
      var da = (a.x - Mx) * nx + (a.y - My) * ny;
      var db = (b.x - Mx) * nx + (b.y - My) * ny;
      if ((da >= 0) !== (db >= 0)) {
        var t = da / (da - db);
        res.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
      }
    }
    var uniq = [];
    for (var k = 0; k < res.length; k++) {
      var dup = false;
      for (var l = 0; l < uniq.length; l++) {
        if (Math.hypot(res[k].x - uniq[l].x, res[k].y - uniq[l].y) < 1e-6) { dup = true; break; }
      }
      if (!dup) uniq.push(res[k]);
    }
    return uniq;
  }

  function drawSoftFold(op, p) {
    var ov = op.softOverlay;
    if (!ov) return;
    var pageRect = op.softTurningRect;
    if (!pageRect) return;
    var layerRect = op.layerRect;
    var W = pageRect.width;
    var H = pageRect.height;
    var ox = pageRect.left - layerRect.left;
    var oy = pageRect.top - layerRect.top;
    var LW = layerRect.width;
    var LH = layerRect.height;
    var dpr = op.softDpr || 1;
    var ctx = ov.getContext('2d');
    if (!op.softBehindSnap && op.newItems && op.newItems.length) {
      op.softBehindSnap = makeSnap(op.newItems[0], op.layerRect);
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, ov.width, ov.height);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    var dir = op.direction;
    var originYRatio = (typeof op.originYRatio === 'number') ? op.originYRatio : 0.5;
    var cornerX = dir > 0 ? W : 0;
    var cornerY = op.softSideGrip ? (H / 2) : (originYRatio < 0.5 ? 0 : H);
    var targetX = dir > 0 ? -W : W;
    var targetY = op.softSideGrip ? cornerY : (cornerY === 0 ? H : 0);

    var isDrag = !!op.drag;
    var D;
    if (isDrag && op.foldX != null && op.foldY != null) {
      D = { x: op.foldX, y: op.foldY };
    } else {
      D = { x: cornerX + (targetX - cornerX) * p,
            y: cornerY + (targetY - cornerY) * p };
    }
    if (op.softSideGrip) {
      D.y = cornerY;
    }
    if (Math.abs(D.x - cornerX) < 0.5 && Math.abs(D.y - cornerY) < 0.5) {
      D.x = cornerX + (dir > 0 ? -1 : 1);
      D.y = cornerY + (cornerY === 0 ? 1 : -1);
    }
    if (op.softSideGrip) {
      D.y = cornerY;
    }

    // Keep the fold from crossing the bound (spine) side: the crease must not
    // intersect the spine edge within the page, so it cannot exceed the spine corners.
    var boundX = dir > 0 ? 0 : W;
    for (var ci = 0; ci < 60; ci++) {
      var cdx = D.x - cornerX;
      var cdy = D.y - cornerY;
      if (Math.abs(cdy) < 1e-9) break;
      var cMx = (cornerX + D.x) / 2;
      var cMy = (cornerY + D.y) / 2;
      var cy0 = cMy + (cdx * (cMx - boundX)) / cdy;
      if (cy0 < 0 || cy0 > H) break;
      if (cy0 < H / 2) D.y -= 2; else D.y += 2;
      if (D.y < -H || D.y > 2 * H + H) break;
    }

    var n = { x: D.x - cornerX, y: D.y - cornerY };
    var len = Math.hypot(n.x, n.y) || 1;
    n.x /= len; n.y /= len;
    var M = { x: (cornerX + D.x) / 2, y: (cornerY + D.y) / 2 };

    // Behind page (C-side): incoming page flat and stationary.
    var polyBehind = clipRectToHalfPlane(0, 0, W, H, M.x + 0, M.y, n.x, n.y, -1);
    if (polyBehind.length >= 3) {
      ctx.save();
      ctx.beginPath();
      for (var bi = 0; bi < polyBehind.length; bi++) {
        var bpt = polyBehind[bi];
        if (bi === 0) ctx.moveTo(ox + bpt.x, oy + bpt.y);
        else ctx.lineTo(ox + bpt.x, oy + bpt.y);
      }
      ctx.closePath();
      ctx.clip();
      var behindSnap = op.softBehindSnap;
      if (behindSnap) {
        ctx.drawImage(behindSnap, ox, oy, W, H);
      } else {
        ctx.fillStyle = '#ffffff';
        ctx.fill();
      }
      ctx.restore();
    }

    // Unfolded (P-side): old page flat.
    ctx.save();
    var polyUnfold = clipRectToHalfPlane(0, 0, W, H, M.x, M.y, n.x, n.y, 1);
    if (polyUnfold.length >= 3) {
      ctx.beginPath();
      for (var ui = 0; ui < polyUnfold.length; ui++) {
        var upt = polyUnfold[ui];
        if (ui === 0) ctx.moveTo(ox + upt.x, oy + upt.y);
        else ctx.lineTo(ox + upt.x, oy + upt.y);
      }
      ctx.closePath();
      ctx.clip();
      if (op.softOldSnap) ctx.drawImage(op.softOldSnap, ox, oy, W, H);
    }
    ctx.restore();

    // Folded flap (reflected C-side): incoming page rotated 180, can extend
    // over the other half of the book.
    var polyFold = clipRectToHalfPlane(0, 0, W, H, M.x, M.y, n.x, n.y, -1);
    var polyFlap = [];
    for (var rf = 0; rf < polyFold.length; rf++) {
      var rpt = polyFold[rf];
      var rd = (rpt.x - M.x) * n.x + (rpt.y - M.y) * n.y;
      polyFlap.push({ x: rpt.x - 2 * rd * n.x, y: rpt.y - 2 * rd * n.y });
    }
    if (polyFlap.length >= 3) {
      ctx.save();
      // clip to layer bounds so flap can extend over adjacent page but not outside viewer
      ctx.beginPath();
      ctx.rect(0, 0, LW, LH);
      ctx.clip();
      ctx.beginPath();
      for (var fi = 0; fi < polyFlap.length; fi++) {
        var fpt = polyFlap[fi];
        if (fi === 0) ctx.moveTo(ox + fpt.x, oy + fpt.y);
        else ctx.lineTo(ox + fpt.x, oy + fpt.y);
      }
      ctx.closePath();
      ctx.clip();
      var snap = op.softBackSnap;
      if (snap) {
        var ar = 1 - 2 * n.x * n.x;
        var br = -2 * n.x * n.y;
        var cr = -2 * n.x * n.y;
        var dr = 1 - 2 * n.y * n.y;
        var er = M.x - ar * M.x - cr * M.y;
        var fr = M.y - br * M.x - dr * M.y;
        // map incoming page (rotated 180) into the flap, offset by page origin
        ctx.transform(-ar, -br, -cr, -dr,
          ox + ar * W + cr * H + er,
          oy + br * W + dr * H + fr);
        ctx.scale(1, -1);
        ctx.translate(0, -H);
        ctx.drawImage(snap, 0, 0, W, H);
      } else {
        ctx.fillStyle = '#ffffff';
        ctx.fill();
      }
      ctx.restore();
    }

    // Crease line shadow
    var pts = lineRectIntersections(M.x, M.y, n.x, n.y, 0, 0, W, H);
    if (pts.length >= 2) {
      ctx.save();
      ctx.strokeStyle = 'rgba(0,0,0,0.28)';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(ox + pts[0].x, oy + pts[0].y);
      ctx.lineTo(ox + pts[1].x, oy + pts[1].y);
      ctx.stroke();
      ctx.restore();
    }
    return;
  }

  function applyProgress(p) {
    if (!op) return;
    p = Math.max(0, Math.min(1, p));
    op.progress = p;

    var dir = op.direction;
    var turnAngle = dir > 0 ? -90 : 90;
    var originY = 'center';
    if (isSoftCover() && typeof op.originYRatio === 'number') {
      originY = Math.max(0, Math.min(100, Math.round(op.originYRatio * 100))) + '%';
    }
    var turnOrigin = dir > 0
      ? ('left ' + originY)
      : ('right ' + originY);
    var p1 = Math.min(1, p / 0.5);
    var p2 = Math.max(0, (p - 0.5) / 0.5);

    var turningIndex = op.oldEls.length > 1
      ? (dir > 0 ? op.oldEls.length - 1 : 0)
      : 0;
    var fadeStatic = op.newBuilt && op.newItems.length === 1 && op.oldCount === 2;

    for (var i = 0; i < op.oldEls.length; i++) {
      var el = op.oldEls[i];
      if (i === turningIndex) {
        el.classList.add('flip-turn');
        if (p < 0.5) {
          el.style.display = '';
          el.style.opacity = '1';
          setSnapTransform(el, turnOrigin, turnAngle * p1);
        } else {
          el.style.display = 'none';
        }
      } else {
        el.classList.remove('flip-turn');
        el.style.display = '';
        setSnapTransform(el, 'center center', 0);
        if (fadeStatic) {
          if (p2 >= 1) {
            el.style.display = 'none';
          } else {
            el.style.opacity = String(1 - p2);
          }
        } else {
          el.style.opacity = '1';
        }
      }
    }

    for (var j = 0; j < op.underEls.length; j++) {
      var under = op.underEls[j];
      if (isSoftCover()) {
        under.style.display = 'none';
        continue;
      }
      under.style.display = '';
      under.style.opacity = '1';
      setSnapTransform(under, 'center center', 0);
      var clip = under.__flipClip;
      if (clip) {
        var cf = p2;
        under.style.clipPath = 'inset(' +
          (clip.top * (1 - cf)) + 'px ' +
          (clip.right * (1 - cf)) + 'px ' +
          (clip.bottom * (1 - cf)) + 'px ' +
          (clip.left * (1 - cf)) + 'px)';
      }
    }

    if (op.newBuilt) {
      for (var k = 0; k < op.downEls.length; k++) {
        var down = op.downEls[k];
        if (isSoftCover()) {
          down.el.style.display = 'none';
          continue;
        }
        if (p2 <= 0) {
          down.el.style.display = 'none';
        } else {
          down.el.style.display = '';
          down.el.style.opacity = '1';
          setSnapTransform(down.el, down.origin, down.startAngle * (1 - p2));
        }
      }
    }

    if (isSoftCover() && op.softOverlay) {
      drawSoftFold(op, p);
    }
  }

  function animateTo(to, ms, onDone) {
    if (!op) return;
    if (op.raf) {
      cancelAnimationFrame(op.raf);
      op.raf = null;
    }
    var from = op.progress;
    var token = ++op.token;
    var start = performance.now();
    var total = Math.max(1, duration(ms));

    function step(now) {
      if (!op || op.token !== token) return;
      var t = Math.min(1, (now - start) / total);
      var eased = t < 0.5
        ? 2 * t * t
        : 1 - Math.pow(-2 * t + 2, 2) / 2;
      applyProgress(from + (to - from) * eased);
      if (t < 1) {
        op.raf = requestAnimationFrame(step);
      } else {
        op.raf = null;
        if (onDone) onDone();
      }
    }
    op.raf = requestAnimationFrame(step);
  }

  function animateCommit() {
    if (!op) return;
    var ms;
    if (op.progress < 0.5) {
      ms = duration(PHASE1_MS) * (0.5 - op.progress) / 0.5 +
        duration(PHASE2_MS);
    } else {
      ms = duration(PHASE2_MS) * (1 - op.progress) / 0.5;
    }
    op.phase2Started = true;
    animateTo(1, Math.max(1, ms), finishOp);
  }

  function maybeStartPhase2() {
    if (!op || !op.newBuilt) return;
    if (op.commitPending) {
      op.commitPending = false;
      animateCommit();
      return;
    }
    if (op.fromDrag) return;
    if (op.phase2Started || op.progress < 0.5) return;
    op.phase2Started = true;
    var ms = duration(PHASE2_MS) * (1 - op.progress) / 0.5;
    animateTo(1, Math.max(1, ms), finishOp);
  }

  function buildNewSnaps() {
    if (!op || op.newBuilt) return false;

    var newItems = captureItems();
    if (!newItems) return false;

    if (op.startPage && !op.fromDrag && app.page !== op.startPage) {
      op.direction = app.page > op.startPage ? 1 : -1;
    }

    var newCount = newItems.length;
    var oldCount = op.oldCount;
    var dir = op.direction;
    var newEls = [];
    for (var i = 0; i < newCount; i++) {
      newEls.push(makeSnap(newItems[i], op.layerRect));
    }

    var underIndices = [];
    var downSpecs = [];
    var dragUnder = op.fromDrag && !(oldCount === 2 && newCount === 2);

    if (dragUnder) {
      // While dragging, show the new page(s) flat under the old page(s), so
      // the page behind the turning page is visible.
      for (var u = 0; u < newCount; u++) {
        underIndices.push(u);
      }
    } else if (oldCount === 2 && newCount === 2) {
      if (dir > 0) {
        underIndices.push(1);
        downSpecs.push({ index: 0, origin: 'right center', startAngle: 90 });
      } else {
        underIndices.push(0);
        downSpecs.push({ index: 1, origin: 'left center', startAngle: -90 });
      }
    } else if (oldCount === 1 && newCount === 1) {
      if (dir > 0) {
        downSpecs.push({ index: 0, origin: 'left center', startAngle: -90 });
      } else {
        downSpecs.push({ index: 0, origin: 'right center', startAngle: 90 });
      }
    } else if (oldCount === 1 && newCount === 2) {
      // Cover opens into a two-page spread.
      downSpecs.push({ index: 0, origin: 'right center', startAngle: 90 });
      downSpecs.push({ index: 1, origin: 'left center', startAngle: -90 });
    } else if (oldCount === 2 && newCount === 1) {
      // Spread closes into a single page.
      if (dir > 0) {
        downSpecs.push({ index: 0, origin: 'left center', startAngle: -90 });
      } else {
        downSpecs.push({ index: 0, origin: 'right center', startAngle: 90 });
      }
    } else {
      for (var f = 0; f < newCount; f++) {
        downSpecs.push({
          index: f,
          origin: dir > 0 ? 'left center' : 'right center',
          startAngle: dir > 0 ? -90 : 90
        });
      }
    }

    var turningIndex = op.oldEls.length > 1
      ? (dir > 0 ? op.oldEls.length - 1 : 0)
      : 0;
    var turningEl = op.oldEls[turningIndex];

    var turnRect = op.oldItems[turningIndex] ? op.oldItems[turningIndex].rect : null;
    for (var ui = 0; ui < underIndices.length; ui++) {
      var underIndex = underIndices[ui];
      var underEl = newEls[underIndex];
      op.underEls.push(underEl);
      if (dragUnder && turnRect) {
        var itemRect = newItems[underIndex].rect;
        var clipLeft = Math.max(itemRect.left, turnRect.left);
        var clipTop = Math.max(itemRect.top, turnRect.top);
        var clipRight = Math.min(itemRect.right, turnRect.right);
        var clipBottom = Math.min(itemRect.bottom, turnRect.bottom);
        if (clipRight > clipLeft && clipBottom > clipTop) {
          var cLeft = clipLeft - itemRect.left;
          var cTop = clipTop - itemRect.top;
          var cRight = itemRect.right - clipRight;
          var cBottom = itemRect.bottom - clipBottom;
          if (cLeft > 0.5 || cTop > 0.5 || cRight > 0.5 || cBottom > 0.5) {
            underEl.__flipClip = {
              left: cLeft,
              top: cTop,
              right: cRight,
              bottom: cBottom
            };
          }
        }
      }
      if (dragUnder) {
        var firstOld = op.oldEls[0];
        if (firstOld && firstOld.parentNode === op.layer) {
          op.layer.insertBefore(underEl, firstOld);
        } else {
          op.layer.appendChild(underEl);
        }
      } else if (turningEl && turningEl.parentNode === op.layer) {
        op.layer.insertBefore(underEl, turningEl);
      } else {
        op.layer.appendChild(underEl);
      }
    }

    for (var d = 0; d < downSpecs.length; d++) {
      var spec = downSpecs[d];
      var downEl = newEls[spec.index];
      downEl.style.display = 'none';
      op.downEls.push({ el: downEl, origin: spec.origin, startAngle: spec.startAngle });
      op.layer.appendChild(downEl);
    }

    if (isSoftCover()) {
      var incomingIndex = 0;
      var grouped = (oldCount === 2 && newCount === 2);
      if (grouped) {
        incomingIndex = dir > 0 ? 0 : (newCount - 1);
      }
      op.softIncomingIndex = incomingIndex;
      if (grouped) {
        op.softBackSnap = newEls[incomingIndex] || null;
      } else {
        op.softBackSnap = null;
      }
      var behindIndex = -1;
      if (underIndices && underIndices.length) {
        behindIndex = underIndices[0];
      } else if (newEls.length === 1) {
        behindIndex = 0;
      } else if (newEls.length > 1) {
        behindIndex = dir > 0 ? (newCount - 1) : 0;
      }
      if (behindIndex >= 0 && behindIndex < newEls.length) {
        op.softBehindSnap = newEls[behindIndex];
      } else {
        op.softBehindSnap = newEls.length ? newEls[0] : null;
      }
      op.softIncomingSnap = op.softBehindSnap;
      for (var hu = 0; hu < op.underEls.length; hu++) {
        if (op.underEls[hu]) op.underEls[hu].style.display = 'none';
      }
      for (var hd = 0; hd < op.downEls.length; hd++) {
        if (op.downEls[hd] && op.downEls[hd].el) op.downEls[hd].el.style.display = 'none';
      }
    }

    op.newItems = newItems;
    op.newBuilt = true;
    clearNewWaitTimers(op);
    applyProgress(op.progress);
    maybeStartPhase2();
    return true;
  }

  function checkNewReady() {
    if (!op || op.newBuilt || !op.navigating) return;
    if (!isPageMode()) {
      finishOp();
      return;
    }
    var pages = getDisplayedPages();
    if (!pages.length) return;
    for (var i = 0; i < pages.length; i++) {
      if (!pageIsRendered(pages[i])) return;
    }
    var nums = sortedNumbers(pages.map(function (pageEl, index) {
      return { pageNumber: parseInt(pageEl.getAttribute('data-page-number'), 10) };
    }));
    if (sameNumbers(op.oldNumbers, nums)) {
      finishOp();
      return;
    }
    buildNewSnaps();
  }

  function startWaitingForNew() {
    if (!op) return;
    op.navigating = true;
    clearNewWaitTimers(op);
    op.checkTimer = setInterval(checkNewReady, 20);
    op.timeoutTimer = setTimeout(function () {
      if (op && !op.newBuilt && !op.drag) finishOp();
    }, 3000);
  }

  function onPageChanging(evt) {
    if (!isPageMode()) return;
    if (!evt || !evt.pageNumber || !evt.previous) return;
    if (op && op.reverting) return;

    if (op && op.awaitingPageChange) {
      op.awaitingPageChange = false;
      startWaitingForNew();
      if (op.drag) return;
      if (op.progress < 0.5) {
        var remaining = duration(PHASE1_MS) * (0.5 - op.progress) / 0.5;
        animateTo(0.5, Math.max(60, remaining), maybeStartPhase2);
      } else {
        maybeStartPhase2();
      }
      return;
    }

    // Extra pagechanging events from one navigation (for example going back a
    // spread) arrive before the new page is ready. Keep the original snapshot.
    if (op && op.navigating && !op.newBuilt) return;

    finishOp();

    var oldItems = captureItems();
    if (!oldItems) return;

    var direction = evt.pageNumber >= evt.previous ? 1 : -1;
    op = createOp(oldItems, direction, evt.previous, false);
    startWaitingForNew();
    animateTo(0.5, duration(PHASE1_MS), maybeStartPhase2);
  }

  function onPageRendered() {
    checkNewReady();
  }

  function onScrollModeChanged() {
    if (!isPageMode()) {
      finishOp();
    }
    updateCursorStyle();
  }

  function isInteractiveTarget(target) {
    if (!target || !target.closest) return false;
    return !!target.closest(
      'a, button, input, textarea, select, summary, [contenteditable="true"], [role="button"]'
    );
  }

  function edgeZoneWidth(width) {
    return Math.min(90, width * 0.1);
  }

  function detectCorner(x, y) {
    if (!isPageMode() || !app.pdfViewer) return null;
    var pages = getDisplayedPages();
    if (!pages.length) return null;
    var rects = [];
    for (var i = 0; i < pages.length; i++) {
      var rect = pages[i].getBoundingClientRect();
      if (rect.width > 2 && rect.height > 2) {
        rects.push({ rect: rect });
      }
    }
    if (!rects.length) return null;
    rects.sort(function (a, b) { return a.rect.left - b.rect.left; });
    var leftRect = rects[0].rect;
    var rightRect = rects[rects.length - 1].rect;

    var zoneX = Math.min(CORNER_SIZE, rightRect.width * 0.3);
    var zoneY = Math.min(CORNER_SIZE, rightRect.height * 0.3);
    var nearRightX = x >= rightRect.right - zoneX && x <= rightRect.right + 8;
    var nearBottom = y >= rightRect.bottom - zoneY && y <= rightRect.bottom + 8;
    var nearTop = y >= rightRect.top - 8 && y <= rightRect.top + zoneY;
    if (app.page < app.pagesCount && nearRightX && (nearBottom || nearTop)) {
      return { direction: 1, pageRect: rightRect };
    }

    var zoneX2 = Math.min(CORNER_SIZE, leftRect.width * 0.3);
    var zoneY2 = Math.min(CORNER_SIZE, leftRect.height * 0.3);
    var nearLeftX = x >= leftRect.left - 8 && x <= leftRect.left + zoneX2;
    var nearBottom2 = y >= leftRect.bottom - zoneY2 && y <= leftRect.bottom + 8;
    var nearTop2 = y >= leftRect.top - 8 && y <= leftRect.top + zoneY2;
    if (app.page > 1 && nearLeftX && (nearBottom2 || nearTop2)) {
      return { direction: -1, pageRect: leftRect };
    }

    var sideX = Math.min(SIDE_GRIP_SIZE, rightRect.width * 0.25);
    var sideNearRight = x >= rightRect.right - sideX && x <= rightRect.right + 8;
    var sideInY = y >= rightRect.top - 8 && y <= rightRect.bottom + 8;
    if (app.page < app.pagesCount && sideNearRight && sideInY) {
      return { direction: 1, pageRect: rightRect, side: true };
    }

    var sideX2 = Math.min(SIDE_GRIP_SIZE, leftRect.width * 0.25);
    var sideNearLeft = x >= leftRect.left - 8 && x <= leftRect.left + sideX2;
    var sideInY2 = y >= leftRect.top - 8 && y <= leftRect.bottom + 8;
    if (app.page > 1 && sideNearLeft && sideInY2) {
      return { direction: -1, pageRect: leftRect, side: true };
    }
    return null;
  }

  function detachDragListeners() {
    window.removeEventListener('pointermove', onPointerMove, true);
    window.removeEventListener('pointerup', onPointerUp, true);
    window.removeEventListener('pointercancel', onPointerUp, true);
  }

  function beginPageMove() {
    if (!op || op.navStarted) return true;
    op.awaitingPageChange = true;
    var moved = false;
    try {
      moved = op.direction > 0
        ? app.pdfViewer.nextPage()
        : app.pdfViewer.previousPage();
    } catch (e) {
      moved = false;
    }
    if (!moved) {
      op.awaitingPageChange = false;
      return false;
    }
    op.navStarted = true;
    if (op.awaitingPageChange) {
      // No pagechanging event was sent.
      op.awaitingPageChange = false;
      op.navStarted = false;
      return false;
    }
    return true;
  }

  function restoreOldAndFinish() {
    if (!op) return;
    var myOp = op;
    myOp.reverting = true;
    clearNewWaitTimers(myOp);
    myOp.navigating = false;
    if (app.page !== myOp.startPage) {
      try {
        app.page = myOp.startPage;
      } catch (e) {}
    }
    var started = performance.now();
    function waitOld() {
      if (!op || op !== myOp) return;
      var pages = getDisplayedPages();
      var nums = sortedNumbers(pages.map(function (pageEl) {
        return { pageNumber: parseInt(pageEl.getAttribute('data-page-number'), 10) };
      }));
      var ready = sameNumbers(myOp.oldNumbers, nums);
      if (ready) {
        for (var i = 0; i < pages.length; i++) {
          if (!pageIsRendered(pages[i])) {
            ready = false;
            break;
          }
        }
      }
      if (ready || performance.now() - started > 800) {
        finishOp();
        return;
      }
      setTimeout(waitOld, 20);
    }
    waitOld();
  }

  function cancelWithRestore() {
    if (!op) return;
    clearNewWaitTimers(op);
    op.navigating = false;
    op.mode = 'animating';
    animateTo(0, duration(CANCEL_MS), restoreOldAndFinish);
  }

  function onPointerDown(evt) {
    if (!isPageMode() || evt.button !== 0 || op || pendingGrip) return;
    if (isInteractiveTarget(evt.target)) return;

    var hit = detectCorner(evt.clientX, evt.clientY);
    if (!hit) return;

    if (hit.side) {
      // Wait for real horizontal movement before starting a drag, so a plain
      // click near the side still turns the page normally.
      pendingGrip = {
        pointerId: evt.pointerId,
        startX: evt.clientX,
        startY: evt.clientY,
        direction: hit.direction,
        pageRect: hit.pageRect,
        side: true
      };
      var pendingContainer = getViewerContainer();
      if (pendingContainer) {
        try {
          pendingContainer.setPointerCapture(evt.pointerId);
        } catch (e) {}
      }
      window.addEventListener('pointermove', onPointerMove, true);
      window.addEventListener('pointerup', onPointerUp, true);
      window.addEventListener('pointercancel', onPointerUp, true);
      return;
    }

    var oldItems = captureItems();
    if (!oldItems) return;

    evt.preventDefault();
    suppressClickUntil = Date.now() + CLICK_SUPPRESS_MS;

    op = createOp(oldItems, hit.direction, app.page, true);
    op.originYRatio = Math.max(0, Math.min(1,
      (evt.clientY - hit.pageRect.top) / Math.max(1, hit.pageRect.height)));
    if (isSoftCover()) {
      op.softSideGrip = !!hit.side;
      if (op.softSideGrip) op.originYRatio = 0.5;
    }
    if (isSoftCover() && op.softTurningRect) {
      op.foldX = evt.clientX - op.softTurningRect.left;
      op.foldY = evt.clientY - op.softTurningRect.top;
    }
    op.mode = 'drag';
    op.drag = {
      pointerId: evt.pointerId,
      startX: evt.clientX,
      startY: evt.clientY,
      pageWidth: hit.pageRect.width,
      ratio: 0,
      moved: false,
      originYRatio: op.originYRatio
    };
    applyProgress(0);

    var container = getViewerContainer();
    if (container) {
      container.style.cursor = 'grabbing';
      try {
        container.setPointerCapture(evt.pointerId);
      } catch (e) {}
    }
    window.addEventListener('pointermove', onPointerMove, true);
    window.addEventListener('pointerup', onPointerUp, true);
    window.addEventListener('pointercancel', onPointerUp, true);
  }

  function onPointerMove(evt) {
    if (!op && pendingGrip) {
      if (evt.pointerId !== pendingGrip.pointerId) return;
      var pg = pendingGrip;
      var startDx = pg.direction > 0
        ? pg.startX - evt.clientX
        : evt.clientX - pg.startX;
      if (startDx < GRIP_START_PX) return;

      pendingGrip = null;
      var oldItems = captureItems();
      if (!oldItems) {
        detachDragListeners();
        return;
      }
      suppressClickUntil = Date.now() + CLICK_SUPPRESS_MS;
      op = createOp(oldItems, pg.direction, app.page, true);
      op.originYRatio = Math.max(0, Math.min(1,
        (pg.startY - pg.pageRect.top) / Math.max(1, pg.pageRect.height)));
      if (isSoftCover()) {
        op.softSideGrip = !!pg.side;
        if (op.softSideGrip) op.originYRatio = 0.5;
      }
      if (isSoftCover() && op.softTurningRect) {
        op.foldX = pg.startX - op.softTurningRect.left;
        op.foldY = pg.startY - op.softTurningRect.top;
      }
      op.mode = 'drag';
      op.drag = {
        pointerId: pg.pointerId,
        startX: pg.startX,
        startY: pg.startY,
        pageWidth: pg.pageRect.width,
        ratio: 0,
        moved: true,
        originYRatio: op.originYRatio
      };
      applyProgress(0);

      var gripContainer = getViewerContainer();
      if (gripContainer) {
        gripContainer.style.cursor = 'grabbing';
        try {
          gripContainer.setPointerCapture(evt.pointerId);
        } catch (e) {}
      }
      var firstRatio = Math.max(0, Math.min(1, startDx / pg.pageRect.width));
      op.drag.ratio = firstRatio;
      applyProgress(firstRatio);
      beginPageMove();
      evt.preventDefault();
      return;
    }

    if (!op || !op.drag || evt.pointerId !== op.drag.pointerId) return;
    var drag = op.drag;
    var dx = op.direction > 0
      ? drag.startX - evt.clientX
      : evt.clientX - drag.startX;
    if (Math.abs(evt.clientX - drag.startX) > 6 ||
        Math.abs(evt.clientY - drag.startY) > 6) {
      drag.moved = true;
    }
    if (dx < 0) dx = 0;
    var ratio = Math.max(0, Math.min(1, dx / drag.pageWidth));
    drag.ratio = ratio;
    if (isSoftCover() && op.softTurningRect) {
      op.foldX = evt.clientX - op.softTurningRect.left;
      op.foldY = evt.clientY - op.softTurningRect.top;
    }
    if (drag.moved && !op.navStarted) beginPageMove();
    applyProgress(ratio);
    evt.preventDefault();
  }

  function onPointerUp(evt) {
    if (!op && pendingGrip) {
      if (evt.pointerId !== pendingGrip.pointerId) return;
      pendingGrip = null;
      detachDragListeners();
      return;
    }
    if (!op || !op.drag || evt.pointerId !== op.drag.pointerId) return;
    var drag = op.drag;
    detachDragListeners();

    var container = getViewerContainer();
    if (container) {
      container.style.cursor = '';
      try {
        container.releasePointerCapture(evt.pointerId);
      } catch (e) {}
    }
    suppressClickUntil = Date.now() + CLICK_SUPPRESS_MS;

    var commit = evt.type !== 'pointercancel' &&
      drag.moved &&
      drag.ratio >= DRAG_START_RATIO;

    if (commit) {
      op.mode = 'animating';
      var ok = op.navStarted ? true : beginPageMove();
      op.drag = null;
      if (!ok) {
        op.awaitingPageChange = false;
        animateTo(0, duration(CANCEL_MS), finishOp);
        return;
      }
      op.commitPending = true;
      if (op.newBuilt) {
        op.commitPending = false;
        animateCommit();
      } else if (op.progress < 0.5) {
        var remaining = duration(PHASE1_MS) * (0.5 - op.progress) / 0.5;
        animateTo(0.5, Math.max(60, remaining), maybeStartPhase2);
      } else {
        maybeStartPhase2();
      }
      return;
    }

    op.drag = null;
    if (op.navStarted) {
      cancelWithRestore();
    } else {
      animateTo(0, duration(CANCEL_MS), finishOp);
    }
  }

  function onViewerClick(evt) {
    if (!isPageMode() || evt.button !== 0 || evt.defaultPrevented) return;
    if (op || Date.now() < suppressClickUntil) return;
    if (isInteractiveTarget(evt.target)) return;
    var selection = window.getSelection && window.getSelection();
    if (selection && String(selection).length > 0) return;

    var container = evt.currentTarget;
    var rect = container.getBoundingClientRect();
    var x = evt.clientX - rect.left;
    var w = rect.width;
    var zone = edgeZoneWidth(w);

    if (x <= zone) {
      evt.preventDefault();
      app.pdfViewer.previousPage();
      container.style.cursor = '';
    } else if (x >= w - zone) {
      evt.preventDefault();
      app.pdfViewer.nextPage();
      container.style.cursor = '';
    }
  }

  function onViewerMouseMove(evt) {
    var container = evt.currentTarget;
    if (!isPageMode() || op) {
      if (!op && container.style.cursor) container.style.cursor = '';
      return;
    }
    var cursor = '';
    var hit = detectCorner(evt.clientX, evt.clientY);
    if (hit) {
      cursor = 'grab';
    } else {
      var rect = container.getBoundingClientRect();
      var x = evt.clientX - rect.left;
      var w = rect.width;
      var zone = edgeZoneWidth(w);
      if (x <= zone && app.page > 1) cursor = 'w-resize';
      else if (x >= w - zone && app.page < app.pagesCount) cursor = 'e-resize';
    }
    if (container.style.cursor !== cursor) container.style.cursor = cursor;
  }

  function updateCursorStyle() {
    var container = getViewerContainer();
    if (!container) return;
    if (!isPageMode() && container.style.cursor && !op) {
      container.style.cursor = '';
    }
  }

  function setup() {
    app = window.PDFViewerApplication;
    if (!app || !app.eventBus) return;
    eventBus = app.eventBus;

    eventBus.on('pagechanging', onPageChanging);
    eventBus.on('pagerendered', onPageRendered);
    eventBus.on('scrollmodechanged', onScrollModeChanged);

    var container = getViewerContainer();
    if (container) {
      container.addEventListener('click', onViewerClick);
      container.addEventListener('mousemove', onViewerMouseMove);
      container.addEventListener('pointerdown', onPointerDown);
      container.addEventListener('mouseleave', function () {
        if (!op) container.style.cursor = '';
      });
    }

  }

  document.addEventListener('webviewerloaded', function () {
    if (window.PDFViewerApplication && window.PDFViewerApplication.initializedPromise) {
      window.PDFViewerApplication.initializedPromise.then(setup, setup);
    } else {
      setup();
    }
  });
})();

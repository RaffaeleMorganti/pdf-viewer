(function () {
  'use strict';

  // Cover mode: 'soft' draws a 2D folded corner; 'hard' rotates pages in 3D.
  var coverMode = 'hard';
  var SOFT = coverMode === 'soft';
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
  var op = null;
  var pendingGrip = null;
  var suppressClickUntil = 0;

  function duration(ms) { return REDUCED_MOTION ? 1 : ms; }
  function clamp(value, min, max) { return Math.max(min, Math.min(max, value)); }
  function px(value) { return parseFloat(value) || 0; }
  function isPageMode() {
    return !!(app && app.pdfViewer && app.pdfViewer.scrollMode === PAGE_MODE);
  }
  function getViewerContainer() { return document.getElementById('viewerContainer'); }

  function getDisplayedPages() {
    var viewer = document.getElementById('viewer');
    return viewer ? Array.prototype.slice.call(viewer.querySelectorAll('.page')) : [];
  }

  function getPageCanvas(pageEl) {
    return pageEl.querySelector('.canvasWrapper canvas') || pageEl.querySelector('canvas');
  }

  // The page element has a transparent border and padding that form the gap
  // between pages. Only the content box is visible, so snapshots and folds
  // use this rect to keep that gap intact.
  function getContentRect(pageEl) {
    var box = pageEl.getBoundingClientRect();
    var style = window.getComputedStyle(pageEl);
    var left = px(style.borderLeftWidth) + px(style.paddingLeft);
    var top = px(style.borderTopWidth) + px(style.paddingTop);
    var right = px(style.borderRightWidth) + px(style.paddingRight);
    var bottom = px(style.borderBottomWidth) + px(style.paddingBottom);
    return {
      left: box.left + left,
      top: box.top + top,
      right: box.right - right,
      bottom: box.bottom - bottom,
      width: Math.max(1, box.width - left - right),
      height: Math.max(1, box.height - top - bottom)
    };
  }

  function pageIsRendered(pageEl) {
    var canvas = getPageCanvas(pageEl);
    if (!canvas || canvas.width <= 0 || canvas.height <= 0) return false;
    var num = parseInt(pageEl.getAttribute('data-page-number'), 10);
    var constants = window.PDFViewerApplicationConstants;
    var rs = constants && constants.RenderingStates;
    var pageView = app.pdfViewer && app.pdfViewer.getPageView
      ? app.pdfViewer.getPageView(num - 1) : null;
    if (rs && pageView && typeof pageView.renderingState === 'number') {
      return pageView.renderingState === rs.FINISHED;
    }
    return !pageEl.classList.contains('loadingIcon') &&
      !pageEl.classList.contains('loading');
  }

  function allDisplayedRendered() {
    var pages = getDisplayedPages();
    if (!pages.length) return false;
    for (var i = 0; i < pages.length; i++) {
      if (!pageIsRendered(pages[i])) return false;
    }
    return true;
  }

  function sortedNumbers(items) {
    return items.map(function (item) { return item.pageNumber; })
      .sort(function (a, b) { return a - b; });
  }

  function displayedNumbers() {
    return sortedNumbers(getDisplayedPages().map(function (pageEl) {
      return { pageNumber: parseInt(pageEl.getAttribute('data-page-number'), 10) };
    }));
  }

  function sameNumbers(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function captureItems() {
    var pages = getDisplayedPages();
    if (!pages.length) return null;
    var items = [];
    for (var i = 0; i < pages.length; i++) {
      var pageEl = pages[i];
      var canvas = getPageCanvas(pageEl);
      if (!canvas || canvas.width <= 0 || canvas.height <= 0) return null;
      var rect = getContentRect(pageEl);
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

  function createLayer() {
    var layer = document.createElement('div');
    var container = getViewerContainer();
    var rect = container ? container.getBoundingClientRect()
      : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
    layer.style.position = 'fixed';
    layer.style.left = rect.left + 'px';
    layer.style.top = rect.top + 'px';
    layer.style.width = rect.width + 'px';
    layer.style.height = rect.height + 'px';
    layer.style.overflow = 'hidden';
    layer.style.pointerEvents = 'none';
    var bg = window.getComputedStyle(document.body).backgroundColor;
    if (bg && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)') {
      layer.style.backgroundColor = bg;
    }
    document.body.appendChild(layer);
    return { layer: layer, rect: rect };
  }

  function makeSnap(item, layerRect) {
    var rect = item.rect;
    var scale = Math.min(
      window.devicePixelRatio || 1,
      MAX_SNAP_DIM / rect.width,
      MAX_SNAP_DIM / rect.height
    );
    if (!(scale > 0)) scale = 1;
    var width = Math.max(1, Math.round(rect.width * scale));
    var height = Math.max(1, Math.round(rect.height * scale));
    var el = document.createElement('canvas');
    el.width = width;
    el.height = height;
    el.style.position = 'absolute';
    el.style.left = (rect.left - layerRect.left) + 'px';
    el.style.top = (rect.top - layerRect.top) + 'px';
    el.style.width = rect.width + 'px';
    el.style.height = rect.height + 'px';
    var ctx = el.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
    try {
      ctx.drawImage(item.canvas, 0, 0, width, height);
    } catch (e) {
      // Keep the white fallback.
    }
    return el;
  }

  function snapTransform(angle) {
    var rotate = 'rotateY(' + angle + 'deg)';
    return SOFT ? rotate : 'perspective(2400px) ' + rotate;
  }

  function setSnapTransform(el, origin, angle) {
    el.style.transformOrigin = origin;
    el.style.transform = snapTransform(angle);
  }

  // Hard-mode shading: an overlay that copies a page's position and rotation
  // and darkens the side near the hinge, fading to transparent.
  function createShadow(snap, origin) {
    var shadow = document.createElement('div');
    shadow.style.position = 'absolute';
    shadow.style.left = snap.style.left;
    shadow.style.top = snap.style.top;
    shadow.style.width = snap.style.width;
    shadow.style.height = snap.style.height;
    shadow.style.pointerEvents = 'none';
    shadow.style.display = 'none';
    shadow.style.background = origin.indexOf('left') === 0
      ? 'linear-gradient(to right, rgba(0, 0, 0, 0.35), rgba(0, 0, 0, 0) 70%)'
      : 'linear-gradient(to left, rgba(0, 0, 0, 0.35), rgba(0, 0, 0, 0) 70%)';
    if (snap.parentNode) snap.parentNode.insertBefore(shadow, snap.nextSibling);
    return shadow;
  }

  function setShadow(shadow, origin, angle) {
    if (!shadow) return;
    var opacity = Math.sin(Math.min(Math.PI / 2, Math.abs(angle) * Math.PI / 180));
    if (opacity < 0.02) {
      shadow.style.display = 'none';
      return;
    }
    shadow.style.display = '';
    shadow.style.transformOrigin = origin;
    shadow.style.transform = snapTransform(angle);
    shadow.style.opacity = opacity.toFixed(3);
  }

  function createSoftState(layerRect, turningRect, gap, oldSnap) {
    var dpr = window.devicePixelRatio || 1;
    var overlay = document.createElement('canvas');
    overlay.width = Math.max(1, Math.round(layerRect.width * dpr));
    overlay.height = Math.max(1, Math.round(layerRect.height * dpr));
    overlay.style.cssText = 'position:absolute;left:0;top:0;pointer-events:none;' +
      'width:' + layerRect.width + 'px;height:' + layerRect.height + 'px';
    if (oldSnap) oldSnap.style.display = 'none';
    return {
      overlay: overlay, turningRect: turningRect, dpr: dpr, oldSnap: oldSnap,
      gap: gap, foldX: null, foldY: null, backSnap: null, backRect: null,
      behindSnap: null, sideGrip: false
    };
  }

  function createOp(oldItems, direction, startPage, fromDrag) {
    var made = createLayer();
    var layer = made.layer;
    var oldEls = oldItems.map(function (item) {
      var el = makeSnap(item, made.rect);
      layer.appendChild(el);
      return el;
    });
    var turningIndex = oldEls.length > 1
      ? (direction > 0 ? oldEls.length - 1 : 0) : 0;
    var turningRect = oldItems[turningIndex].rect;
    var soft = null;
    var turnShadow = null;

    if (SOFT) {
      var gap = 0;
      if (oldItems.length === 2) {
        var other = oldItems[direction > 0 ? 0 : 1].rect;
        gap = direction > 0
          ? Math.max(0, turningRect.left - other.right)
          : Math.max(0, other.left - turningRect.right);
      }
      soft = createSoftState(made.rect, turningRect, gap, oldEls[turningIndex]);
      layer.appendChild(soft.overlay);
    } else {
      // Keep the turning page above the other old page in both directions.
      if (turningIndex !== oldEls.length - 1) layer.appendChild(oldEls[turningIndex]);
      turnShadow = createShadow(oldEls[turningIndex],
        direction > 0 ? 'left center' : 'right center');
    }

    return {
      layer: layer, layerRect: made.rect, direction: direction,
      oldItems: oldItems, oldEls: oldEls, oldCount: oldItems.length,
      oldNumbers: sortedNumbers(oldItems), startPage: startPage || 0,
      fromDrag: !!fromDrag, originYRatio: 0.5, turningIndex: turningIndex,
      progress: 0, raf: null, token: 0, newItems: null, newBuilt: false,
      underEls: [], downEls: [], navigating: false, navStarted: false,
      commitPending: false, reverting: false, awaitingPageChange: false,
      phase2Started: false, checkTimer: null, timeoutTimer: null,
      drag: null, soft: soft, turnShadow: turnShadow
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

  function attachDragListeners() {
    window.addEventListener('pointermove', onPointerMove, true);
    window.addEventListener('pointerup', onPointerUp, true);
    window.addEventListener('pointercancel', onPointerUp, true);
  }

  function detachDragListeners() {
    window.removeEventListener('pointermove', onPointerMove, true);
    window.removeEventListener('pointerup', onPointerUp, true);
    window.removeEventListener('pointercancel', onPointerUp, true);
  }

  function finishOp() {
    if (!op) return;
    if (op.raf) cancelAnimationFrame(op.raf);
    op.token++;
    clearNewWaitTimers(op);
    detachDragListeners();
    if (op.layer && op.layer.parentNode) op.layer.parentNode.removeChild(op.layer);
    op = null;
  }

  // ---- Soft fold geometry ----

  function softCorner(currentOp) {
    var rect = currentOp.soft.turningRect;
    return {
      x: currentOp.direction > 0 ? rect.width : 0,
      y: currentOp.soft.sideGrip ? rect.height / 2
        : (currentOp.originYRatio < 0.5 ? 0 : rect.height)
    };
  }

  function softFullFold(currentOp, progress) {
    var rect = currentOp.soft.turningRect;
    var corner = softCorner(currentOp);
    var gap = currentOp.soft.gap;
    // At progress 1 the crease sits in the middle of the page gap (the spine).
    var spine = currentOp.direction > 0 ? -gap / 2 : rect.width + gap / 2;
    var targetX = 2 * spine - corner.x;
    return {
      x: corner.x + (targetX - corner.x) * progress,
      y: corner.y
    };
  }

  function currentSoftFold(currentOp) {
    var soft = currentOp.soft;
    if (soft.foldX != null && soft.foldY != null) {
      return { x: soft.foldX, y: soft.foldY };
    }
    return softFullFold(currentOp, currentOp.progress);
  }

  // Drag the corner relative to where it was gripped, so the fold starts
  // closed at the visible page corner and stays inside the page bounds.
  function updateSoftFold(currentOp, clientX, clientY) {
    var soft = currentOp.soft;
    var rect = soft.turningRect;
    if (!rect || !currentOp.drag) return;
    var corner = softCorner(currentOp);
    var full = softFullFold(currentOp, 1);
    var minX = Math.min(corner.x, full.x);
    var maxX = Math.max(corner.x, full.x);
    soft.foldX = clamp(corner.x + clientX - currentOp.drag.startX, minX, maxX);
    soft.foldY = soft.sideGrip ? corner.y
      : clamp(corner.y + clientY - currentOp.drag.startY, 0, rect.height);
  }

  function reflectPoint(pt, M, n) {
    var d = (pt.x - M.x) * n.x + (pt.y - M.y) * n.y;
    return { x: pt.x - 2 * d * n.x, y: pt.y - 2 * d * n.y };
  }

  function clipHalfPlane(poly, M, n, sign) {
    var out = [];
    var count = poly.length;
    for (var i = 0; i < count; i++) {
      var a = poly[i];
      var b = poly[(i + 1) % count];
      var da = sign * ((a.x - M.x) * n.x + (a.y - M.y) * n.y);
      var db = sign * ((b.x - M.x) * n.x + (b.y - M.y) * n.y);
      var aIn = da >= -1e-9;
      var bIn = db >= -1e-9;
      if (aIn) out.push({ x: a.x, y: a.y });
      if (aIn !== bIn) {
        var t = da / (da - db);
        out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
      }
    }
    return out;
  }

  function tracePoly(ctx, poly, ox, oy) {
    ctx.beginPath();
    for (var i = 0; i < poly.length; i++) {
      var pt = poly[i];
      if (i === 0) ctx.moveTo(ox + pt.x, oy + pt.y);
      else ctx.lineTo(ox + pt.x, oy + pt.y);
    }
    ctx.closePath();
  }

  function drawInPoly(ctx, poly, ox, oy, paint) {
    if (poly.length < 3) return;
    ctx.save();
    tracePoly(ctx, poly, ox, oy);
    ctx.clip();
    paint();
    ctx.restore();
  }

  function shadowGradient(ctx, x0, y0, x1, y1, alpha) {
    var grad = ctx.createLinearGradient(x0, y0, x1, y1);
    grad.addColorStop(0, 'rgba(0, 0, 0, ' + alpha.toFixed(3) + ')');
    grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
    return grad;
  }

  // Paint an image into a polygon and shade it toward one side of the crease.
  function paintPoly(ctx, poly, ox, oy, LW, LH, image, snapRect, M, dir, len, alpha) {
    drawInPoly(ctx, poly, ox, oy, function () {
      if (image) ctx.drawImage(image, ox, oy, snapRect.width, snapRect.height);
      else { ctx.fillStyle = '#fff'; ctx.fill(); }
      if (alpha > 0.01) {
        ctx.fillStyle = shadowGradient(ctx,
          ox + M.x, oy + M.y,
          ox + M.x + dir.x * len, oy + M.y + dir.y * len, alpha);
        ctx.fillRect(0, 0, LW, LH);
      }
    });
  }

  function drawSoftFold(currentOp, p) {
    var soft = currentOp.soft;
    var overlay = soft.overlay;
    var rect = soft.turningRect;
    if (!overlay || !rect) return;

    var layerRect = currentOp.layerRect;
    var W = rect.width;
    var H = rect.height;
    var ox = rect.left - layerRect.left;
    var oy = rect.top - layerRect.top;
    var LW = layerRect.width;
    var LH = layerRect.height;
    var ctx = overlay.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, overlay.width, overlay.height);
    ctx.setTransform(soft.dpr, 0, 0, soft.dpr, 0, 0);

    var dir = currentOp.direction;
    var corner = softCorner(currentOp);
    var fold = currentSoftFold(currentOp);
    var D = { x: fold.x, y: soft.sideGrip ? corner.y : fold.y };
    if (Math.abs(D.x - corner.x) < 0.5 && Math.abs(D.y - corner.y) < 0.5) {
      D.x = corner.x + (dir > 0 ? -1 : 1);
      D.y = corner.y + (corner.y === 0 ? 1 : -1);
    }
    if (soft.sideGrip) D.y = corner.y;

    // Keep the crease from crossing the spine edge inside the page.
    var boundX = dir > 0 ? 0 : W;
    for (var i = 0; i < 60; i++) {
      var cdx = D.x - corner.x;
      var cdy = D.y - corner.y;
      if (Math.abs(cdy) < 1e-9) break;
      var cy = (corner.y + D.y) / 2 +
        (cdx * ((corner.x + D.x) / 2 - boundX)) / cdy;
      if (cy < 0 || cy > H) break;
      D.y += cy < H / 2 ? -2 : 2;
      if (D.y < -H || D.y > 3 * H) break;
    }
    if (soft.sideGrip) D.y = corner.y;

    var nx = D.x - corner.x;
    var ny = D.y - corner.y;
    var length = Math.hypot(nx, ny) || 1;
    var n = { x: nx / length, y: ny / length };
    var M = { x: (corner.x + D.x) / 2, y: (corner.y + D.y) / 2 };
    var page = [{ x: 0, y: 0 }, { x: W, y: 0 }, { x: W, y: H }, { x: 0, y: H }];
    var behind = clipHalfPlane(page, M, n, -1);
    var flat = clipHalfPlane(page, M, n, 1);
    var flap = behind.map(function (pt) { return reflectPoint(pt, M, n); });

    // Fade shading in and out so the overlay matches the flat pages at both ends.
    var fade = Math.sin(Math.PI * p);
    var shadowLen = Math.max(16, Math.min(W, H) * 0.1);

    // Revealed page behind the lifted corner, shaded near the crease.
    paintPoly(ctx, behind, ox, oy, LW, LH, soft.behindSnap, rect, M,
      { x: -n.x, y: -n.y }, shadowLen, 0.28 * fade);
    // Old page that is still flat.
    drawInPoly(ctx, flat, ox, oy, function () {
      if (soft.oldSnap) ctx.drawImage(soft.oldSnap, ox, oy, W, H);
    });

    // Folded flap: the part of the old page reflected across the crease,
    // showing the back side (the incoming page) and shaded near the crease.
    if (flap.length < 3) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, LW, LH);
    ctx.clip();
    tracePoly(ctx, flap, ox, oy);
    ctx.clip();
    if (soft.backSnap && soft.backRect) {
      var bx = soft.backRect.left - layerRect.left;
      var by = soft.backRect.top - layerRect.top;
      var bw = soft.backRect.width;
      var bh = soft.backRect.height;
      var spine = ox + (dir > 0 ? -soft.gap / 2 : W + soft.gap / 2);
      var ar = 1 - 2 * n.x * n.x;
      var br = -2 * n.x * n.y;
      var dr = 1 - 2 * n.y * n.y;
      var mx = ox + M.x;
      var my = oy + M.y;
      var sx = 2 * spine - bx - mx;
      var sy = by - my;
      // Mirror the back page onto the sheet, then reflect it across the crease.
      ctx.save();
      ctx.transform(-ar, -br, br, dr,
        ar * sx + br * sy + mx, br * sx + dr * sy + my);
      ctx.drawImage(soft.backSnap, 0, 0, bw, bh);
      ctx.restore();
    } else {
      ctx.fillStyle = '#fff';
      ctx.fill();
    }
    if (fade > 0.01) {
      ctx.fillStyle = shadowGradient(ctx,
        ox + M.x, oy + M.y,
        ox + M.x + n.x * shadowLen, oy + M.y + n.y * shadowLen,
        0.42 * fade);
      ctx.fillRect(0, 0, LW, LH);
    }
    ctx.restore();
  }

  // ---- Progress and animation ----

  function applyProgress(p) {
    if (!op) return;
    p = clamp(p, 0, 1);
    op.progress = p;

    var dir = op.direction;
    var turnAngle = dir > 0 ? -90 : 90;
    var originY = SOFT ? Math.round(clamp(op.originYRatio, 0, 1) * 100) + '%' : 'center';
    var turnOrigin = dir > 0 ? ('left ' + originY) : ('right ' + originY);
    var p1 = Math.min(1, p / 0.5);
    var p2 = Math.max(0, (p - 0.5) / 0.5);
    var fadeStatic = op.newBuilt && op.newItems.length === 1 && op.oldCount === 2;

    op.oldEls.forEach(function (el, i) {
      if (i === op.turningIndex) {
        if (!SOFT && p < 0.5) {
          el.style.display = '';
          el.style.opacity = '1';
          setSnapTransform(el, turnOrigin, turnAngle * p1);
        } else {
          el.style.display = 'none';
        }
      } else {
        el.style.display = '';
        setSnapTransform(el, 'center center', 0);
        if (fadeStatic) {
          if (p2 >= 1) el.style.display = 'none';
          else el.style.opacity = String(1 - p2);
        } else {
          el.style.opacity = '1';
        }
      }
    });

    op.underEls.forEach(function (under) {
      under.style.display = '';
      under.style.opacity = '1';
      setSnapTransform(under, 'center center', 0);
      var clip = under.__flipClip;
      if (clip) {
        under.style.clipPath = 'inset(' +
          (clip.top * (1 - p2)) + 'px ' + (clip.right * (1 - p2)) + 'px ' +
          (clip.bottom * (1 - p2)) + 'px ' + (clip.left * (1 - p2)) + 'px)';
      }
    });

    if (op.newBuilt) {
      op.downEls.forEach(function (down) {
        if (p2 <= 0) {
          down.el.style.display = 'none';
          if (down.shadow) down.shadow.style.display = 'none';
        } else {
          var angle = down.startAngle * (1 - p2);
          down.el.style.display = '';
          down.el.style.opacity = '1';
          setSnapTransform(down.el, down.origin, angle);
          setShadow(down.shadow, down.origin, angle);
        }
      });
    }

    if (SOFT) drawSoftFold(op, p);
    else setShadow(op.turnShadow, turnOrigin, turnAngle * p1);
  }

  function animateTo(to, ms, onDone) {
    if (!op) return;
    if (op.raf) cancelAnimationFrame(op.raf);
    var from = op.progress;
    var token = ++op.token;
    var start = performance.now();
    var total = Math.max(1, duration(ms));
    var softFrom = null;
    var softTo = null;
    if (SOFT && op.soft) {
      softFrom = currentSoftFold(op);
      softTo = softFullFold(op, to);
      op.soft.foldX = softFrom.x;
      op.soft.foldY = softFrom.y;
    }

    function step(now) {
      if (!op || op.token !== token) return;
      var t = Math.min(1, (now - start) / total);
      var eased = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
      var p = from + (to - from) * eased;
      if (softFrom) {
        var span = to - from;
        var k = Math.abs(span) > 1e-6 ? (p - from) / span : 1;
        op.soft.foldX = softFrom.x + (softTo.x - softFrom.x) * k;
        op.soft.foldY = softFrom.y + (softTo.y - softFrom.y) * k;
      }
      applyProgress(p);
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
    var ms = op.progress < 0.5
      ? duration(PHASE1_MS) * (0.5 - op.progress) / 0.5 + duration(PHASE2_MS)
      : duration(PHASE2_MS) * (1 - op.progress) / 0.5;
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
    if (op.fromDrag || op.phase2Started || op.progress < 0.5) return;
    op.phase2Started = true;
    var ms = duration(PHASE2_MS) * (1 - op.progress) / 0.5;
    animateTo(1, Math.max(1, ms), finishOp);
  }

  // ---- New page snapshots ----

  function transitionSpec(oldCount, newCount, dir, fromDrag) {
    var underIndices = [];
    var downSpecs = [];
    var dragUnder = fromDrag && !(oldCount === 2 && newCount === 2);
    if (dragUnder) {
      for (var u = 0; u < newCount; u++) underIndices.push(u);
    } else if (oldCount === 2 && newCount === 2) {
      underIndices.push(dir > 0 ? 1 : 0);
      downSpecs.push(dir > 0
        ? { index: 0, origin: 'right center', startAngle: 90 }
        : { index: 1, origin: 'left center', startAngle: -90 });
    } else if (oldCount === 1 && newCount === 1) {
      downSpecs.push(dir > 0
        ? { index: 0, origin: 'left center', startAngle: -90 }
        : { index: 0, origin: 'right center', startAngle: 90 });
    } else if (oldCount === 1 && newCount === 2) {
      // Cover opens into a two-page spread.
      downSpecs.push({ index: 0, origin: 'right center', startAngle: 90 });
      downSpecs.push({ index: 1, origin: 'left center', startAngle: -90 });
    } else if (oldCount === 2 && newCount === 1) {
      // Spread closes into a single page.
      downSpecs.push(dir > 0
        ? { index: 0, origin: 'left center', startAngle: -90 }
        : { index: 0, origin: 'right center', startAngle: 90 });
    } else {
      for (var f = 0; f < newCount; f++) {
        downSpecs.push({
          index: f,
          origin: dir > 0 ? 'left center' : 'right center',
          startAngle: dir > 0 ? -90 : 90
        });
      }
    }
    return { underIndices: underIndices, downSpecs: downSpecs, dragUnder: dragUnder };
  }

  function buildNewSnaps() {
    if (!op || op.newBuilt) return false;
    var newItems = captureItems();
    if (!newItems) return false;
    if (op.startPage && !op.fromDrag && app.page !== op.startPage) {
      op.direction = app.page > op.startPage ? 1 : -1;
    }

    var dir = op.direction;
    var oldCount = op.oldCount;
    var newCount = newItems.length;
    var newEls = newItems.map(function (item) {
      return makeSnap(item, op.layerRect);
    });
    var spec = transitionSpec(oldCount, newCount, dir, op.fromDrag);

    if (SOFT) {
      var soft = op.soft;
      var grouped = oldCount === 2 && newCount === 2;
      var backIndex = grouped ? (dir > 0 ? 0 : newCount - 1) : -1;
      soft.backSnap = backIndex >= 0 ? newEls[backIndex] : null;
      soft.backRect = backIndex >= 0 ? newItems[backIndex].rect : null;
      var behindIndex;
      if (spec.underIndices.length) behindIndex = spec.underIndices[0];
      else if (newCount === 1) behindIndex = 0;
      else behindIndex = dir > 0 ? newCount - 1 : 0;
      soft.behindSnap = newEls[behindIndex] || newEls[0] || null;
    } else {
      var turningEl = op.oldEls[op.turningIndex];
      var turnRect = op.oldItems[op.turningIndex].rect;
      spec.underIndices.forEach(function (index) {
        var underEl = newEls[index];
        op.underEls.push(underEl);
        if (spec.dragUnder) {
          var itemRect = newItems[index].rect;
          var left = Math.max(itemRect.left, turnRect.left);
          var top = Math.max(itemRect.top, turnRect.top);
          var right = Math.min(itemRect.right, turnRect.right);
          var bottom = Math.min(itemRect.bottom, turnRect.bottom);
          if (right > left && bottom > top) {
            var clip = {
              left: left - itemRect.left, top: top - itemRect.top,
              right: itemRect.right - right, bottom: itemRect.bottom - bottom
            };
            if (clip.left > 0.5 || clip.top > 0.5 ||
                clip.right > 0.5 || clip.bottom > 0.5) {
              underEl.__flipClip = clip;
            }
          }
          var firstOld = op.oldEls[0];
          if (firstOld && firstOld.parentNode === op.layer) {
            op.layer.insertBefore(underEl, firstOld);
          } else op.layer.appendChild(underEl);
        } else if (turningEl && turningEl.parentNode === op.layer) {
          op.layer.insertBefore(underEl, turningEl);
        } else op.layer.appendChild(underEl);
      });

      spec.downSpecs.forEach(function (downSpec) {
        var downEl = newEls[downSpec.index];
        downEl.style.display = 'none';
        op.layer.appendChild(downEl);
        op.downEls.push({
          el: downEl, origin: downSpec.origin,
          startAngle: downSpec.startAngle,
          shadow: createShadow(downEl, downSpec.origin)
        });
      });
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
    if (!isPageMode()) { finishOp(); return; }
    if (!allDisplayedRendered()) return;
    if (sameNumbers(op.oldNumbers, displayedNumbers())) {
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

    // Extra pagechanging events from one navigation arrive before the new page
    // is ready. Keep the original snapshot.
    if (op && op.navigating && !op.newBuilt) return;

    finishOp();
    var oldItems = captureItems();
    if (!oldItems) return;
    var direction = evt.pageNumber >= evt.previous ? 1 : -1;
    op = createOp(oldItems, direction, evt.previous, false);
    startWaitingForNew();
    animateTo(0.5, duration(PHASE1_MS), maybeStartPhase2);
  }

  function onPageRendered() { checkNewReady(); }

  function onScrollModeChanged() {
    if (!isPageMode()) finishOp();
    updateCursorStyle();
  }

  // ---- Pointer input ----

  function isInteractiveTarget(target) {
    if (!target || !target.closest) return false;
    return !!target.closest(
      'a, button, input, textarea, select, summary, [contenteditable="true"], [role="button"]'
    );
  }

  function edgeZoneWidth(width) { return Math.min(90, width * 0.1); }

  function hitPageEdge(rect, x, y, direction) {
    var isRight = direction > 0;
    var edgeX = isRight ? rect.right : rect.left;
    var cornerX = Math.min(CORNER_SIZE, rect.width * 0.3);
    var cornerY = Math.min(CORNER_SIZE, rect.height * 0.3);
    var inCornerX = isRight
      ? x >= edgeX - cornerX && x <= edgeX + 8
      : x >= edgeX - 8 && x <= edgeX + cornerX;
    var inCornerY = y >= rect.top - 8 && y <= rect.top + cornerY ||
      y >= rect.bottom - cornerY && y <= rect.bottom + 8;
    if (inCornerX && inCornerY) return { direction: direction, pageRect: rect };

    var sideX = Math.min(SIDE_GRIP_SIZE, rect.width * 0.25);
    var inSideX = isRight
      ? x >= edgeX - sideX && x <= edgeX + 8
      : x >= edgeX - 8 && x <= edgeX + sideX;
    if (inSideX && y >= rect.top - 8 && y <= rect.bottom + 8) {
      return { direction: direction, pageRect: rect, side: true };
    }
    return null;
  }

  function detectCorner(x, y) {
    if (!isPageMode() || !app.pdfViewer) return null;
    var rects = getDisplayedPages().map(getContentRect)
      .filter(function (rect) { return rect.width > 2 && rect.height > 2; })
      .sort(function (a, b) { return a.left - b.left; });
    if (!rects.length) return null;
    var hit = null;
    if (app.page < app.pagesCount) {
      hit = hitPageEdge(rects[rects.length - 1], x, y, 1);
    }
    if (!hit && app.page > 1) hit = hitPageEdge(rects[0], x, y, -1);
    return hit;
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
      try { app.page = myOp.startPage; } catch (e) {}
    }
    var started = performance.now();
    function waitOld() {
      if (!op || op !== myOp) return;
      var ready = sameNumbers(myOp.oldNumbers, displayedNumbers()) &&
        allDisplayedRendered();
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
    animateTo(0, duration(CANCEL_MS), restoreOldAndFinish);
  }

  function startDragOp(oldItems, hit, startX, startY, pointerId, side, moved) {
    op = createOp(oldItems, hit.direction, app.page, true);
    op.originYRatio = clamp(
      (startY - hit.pageRect.top) / Math.max(1, hit.pageRect.height), 0, 1);
    if (SOFT) {
      op.soft.sideGrip = !!side;
      if (op.soft.sideGrip) op.originYRatio = 0.5;
    }
    op.drag = {
      pointerId: pointerId, startX: startX, startY: startY,
      pageWidth: hit.pageRect.width, ratio: 0, moved: !!moved
    };
    if (SOFT) updateSoftFold(op, startX, startY);
    applyProgress(0);

    var container = getViewerContainer();
    if (container) {
      container.style.cursor = 'grabbing';
      try { container.setPointerCapture(pointerId); } catch (e) {}
    }
    attachDragListeners();
  }

  function capturePendingGrip() {
    var container = getViewerContainer();
    if (!container) return;
    try { container.setPointerCapture(pendingGrip.pointerId); } catch (e) {}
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
        pointerId: evt.pointerId, startX: evt.clientX, startY: evt.clientY,
        direction: hit.direction, pageRect: hit.pageRect
      };
      capturePendingGrip();
      attachDragListeners();
      return;
    }

    var oldItems = captureItems();
    if (!oldItems) return;
    evt.preventDefault();
    suppressClickUntil = Date.now() + CLICK_SUPPRESS_MS;
    startDragOp(oldItems, hit, evt.clientX, evt.clientY, evt.pointerId, false, false);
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
      if (!oldItems) { detachDragListeners(); return; }
      suppressClickUntil = Date.now() + CLICK_SUPPRESS_MS;
      startDragOp(oldItems, { direction: pg.direction, pageRect: pg.pageRect },
        pg.startX, pg.startY, evt.pointerId, true, true);
      updateSoftFold(op, evt.clientX, evt.clientY);
      var firstRatio = clamp(startDx / pg.pageRect.width, 0, 1);
      op.drag.ratio = firstRatio;
      applyProgress(firstRatio);
      beginPageMove();
      evt.preventDefault();
      return;
    }

    if (!op || !op.drag || evt.pointerId !== op.drag.pointerId) return;
    var drag = op.drag;
    if (Math.abs(evt.clientX - drag.startX) > 6 ||
        Math.abs(evt.clientY - drag.startY) > 6) drag.moved = true;
    var dx = op.direction > 0
      ? drag.startX - evt.clientX
      : evt.clientX - drag.startX;
    var ratio = clamp(dx / drag.pageWidth, 0, 1);
    drag.ratio = ratio;
    if (SOFT) updateSoftFold(op, evt.clientX, evt.clientY);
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
      try { container.releasePointerCapture(evt.pointerId); } catch (e) {}
    }
    suppressClickUntil = Date.now() + CLICK_SUPPRESS_MS;

    var commit = evt.type !== 'pointercancel' && drag.moved &&
      drag.ratio >= DRAG_START_RATIO;
    if (commit) {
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
    if (op.navStarted) cancelWithRestore();
    else animateTo(0, duration(CANCEL_MS), finishOp);
  }

  // ---- Click and cursor ----

  function onViewerClick(evt) {
    if (!isPageMode() || evt.button !== 0 || evt.defaultPrevented) return;
    if (op || Date.now() < suppressClickUntil) return;
    if (isInteractiveTarget(evt.target)) return;
    var selection = window.getSelection && window.getSelection();
    if (selection && String(selection).length > 0) return;

    var container = evt.currentTarget;
    var rect = container.getBoundingClientRect();
    var x = evt.clientX - rect.left;
    var zone = edgeZoneWidth(rect.width);
    if (x <= zone) {
      evt.preventDefault();
      app.pdfViewer.previousPage();
      container.style.cursor = '';
    } else if (x >= rect.width - zone) {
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
    if (detectCorner(evt.clientX, evt.clientY)) {
      cursor = 'grab';
    } else {
      var rect = container.getBoundingClientRect();
      var x = evt.clientX - rect.left;
      var zone = edgeZoneWidth(rect.width);
      if (x <= zone && app.page > 1) cursor = 'w-resize';
      else if (x >= rect.width - zone && app.page < app.pagesCount) cursor = 'e-resize';
    }
    if (container.style.cursor !== cursor) container.style.cursor = cursor;
  }

  function updateCursorStyle() {
    var container = getViewerContainer();
    if (container && !isPageMode() && container.style.cursor && !op) {
      container.style.cursor = '';
    }
  }

  function setup() {
    app = window.PDFViewerApplication;
    if (!app || !app.eventBus) return;
    app.eventBus.on('pagechanging', onPageChanging);
    app.eventBus.on('pagerendered', onPageRendered);
    app.eventBus.on('scrollmodechanged', onScrollModeChanged);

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

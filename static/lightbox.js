// Carousel modal for grid items (base lightbox provided by site_kit)
(function () {
  var modal = document.getElementById('post-modal');
  if (!modal) return;

  var track = modal.querySelector('#modal-track');
  var modalTitle = modal.querySelector('.modal-title');
  var modalDate = modal.querySelector('.modal-date');
  var modalPostCaption = modal.querySelector('#modal-post-caption');
  var modalTags = modal.querySelector('.modal-tags');
  var modalLink = modal.querySelector('.modal-link');
  var modalClose = modal.querySelector('.modal-close');
  var prevBtn = modal.querySelector('.carousel-prev');
  var nextBtn = modal.querySelector('.carousel-next');
  var dotsContainer = modal.querySelector('#carousel-dots');
  var counter = modal.querySelector('#carousel-counter');

  var MAX_DOTS = 20;  // beyond this the counter alone is clearer
  var images = [];
  var currentIdx = 0;
  var targetIdx = null;  // set while a button/key-driven slide is animating

  // Exact (possibly fractional) width; clientWidth is rounded and would drift
  function slideWidth() { return track.getBoundingClientRect().width; }

  function parseList(json) {
    try { return JSON.parse(json || '[]'); } catch (e) { return []; }
  }

  // Load a photo and its neighbours, so the next slide is ready
  function loadAround(idx) {
    for (var i = idx - 1; i <= idx + 1; i++) {
      var img = track.children[i] && track.children[i].querySelector('.modal-img');
      if (img && !img.getAttribute('src')) img.src = images[i];
    }
  }

  function updateCarousel() {
    loadAround(currentIdx);
    dotsContainer.querySelectorAll('.carousel-dot').forEach(function (d, i) {
      d.classList.toggle('active', i === currentIdx);
    });
    counter.textContent = (currentIdx + 1) + ' / ' + images.length;
    prevBtn.classList.toggle('visible', currentIdx > 0);
    nextBtn.classList.toggle('visible', currentIdx < images.length - 1);
  }

  function goTo(idx) {
    if (idx < 0 || idx >= images.length || idx === currentIdx) return;
    currentIdx = targetIdx = idx;
    updateCarousel();
    var reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    track.scrollTo({ left: idx * slideWidth(), behavior: reduced ? 'auto' : 'smooth' });
  }

  function buildSlide(ratio, caption) {
    var slide = document.createElement('figure');
    slide.className = 'modal-slide';
    var inner = document.createElement('div');
    inner.className = 'modal-slide-inner';
    inner.style.setProperty('--r', ratio);
    var img = document.createElement('img');
    img.className = 'modal-img';
    img.alt = modalTitle.textContent;
    img.draggable = false;
    var cap = document.createElement('figcaption');
    cap.className = 'modal-photo-caption';
    cap.dir = 'auto';
    cap.textContent = caption;
    inner.classList.toggle('has-caption', !!caption);
    // Tap toggles captions for the whole viewer, so the state carries across photos
    inner.addEventListener('click', function () {
      if (cap.textContent) modal.classList.toggle('show-captions');
    });
    inner.appendChild(img);
    inner.appendChild(cap);
    slide.appendChild(inner);
    return slide;
  }

  function openModal(item) {
    images = parseList(item.dataset.images);
    if (images.length === 0) {
      var thumb = item.querySelector('img');
      images = thumb ? [thumb.dataset.src || thumb.src] : [];
    }
    var captions = parseList(item.dataset.captions);
    var ratios = parseList(item.dataset.ratios);
    ratios = images.map(function (_, i) { return ratios[i] || 1; });

    modal.dataset.slug = item.dataset.slug || '';
    modalTitle.textContent = item.dataset.title || '';
    modalDate.textContent = item.dataset.date || '';
    // Post caption (persistent across all photos)
    var postCap = item.dataset.postCaption || item.dataset.excerpt || '';
    modalPostCaption.textContent = postCap;
    modalPostCaption.style.display = postCap ? '' : 'none';
    modalTags.innerHTML = item.dataset.tags || '';
    modalLink.href = item.dataset.url || '';

    // Fix the stage size for this post (see .modal-overlay in style.css)
    modal.style.setProperty('--r-min', Math.min.apply(null, ratios));
    modal.style.setProperty('--r-max', Math.max.apply(null, ratios));

    track.innerHTML = '';
    images.forEach(function (_, i) {
      track.appendChild(buildSlide(ratios[i], captions[i] || ''));
    });

    var multi = images.length > 1;
    var showDots = multi && images.length <= MAX_DOTS;
    dotsContainer.innerHTML = '';
    if (showDots) {
      images.forEach(function (_, i) {
        var dot = document.createElement('button');
        dot.className = 'carousel-dot';
        dot.setAttribute('aria-label', 'Image ' + (i + 1));
        dot.addEventListener('click', function () { goTo(i); });
        dotsContainer.appendChild(dot);
      });
    }
    modal.classList.toggle('multi', showDots);
    dotsContainer.classList.toggle('visible', showDots);
    counter.classList.toggle('visible', multi);

    currentIdx = 0;
    targetIdx = null;
    track.scrollLeft = 0;
    modal.querySelector('.modal-content').scrollTop = 0;
    modal.querySelector('.modal-details').scrollTop = 0;
    updateCarousel();
    modal.classList.add('open');
    document.body.style.overflow = 'hidden';
    history.pushState({ modal: 'carousel' }, '');
  }

  function closeModal() {
    if (!modal.classList.contains('open')) return;
    modal.classList.remove('open');
    document.body.style.overflow = '';
  }

  // Click grid items to open modal
  document.querySelectorAll('.grid-item').forEach(function (item) {
    item.addEventListener('click', function () { openModal(item); });
  });

  // Carousel navigation
  prevBtn.addEventListener('click', function () { goTo(currentIdx - 1); });
  nextBtn.addEventListener('click', function () { goTo(currentIdx + 1); });

  // Follow swipes and trackpad scrolling
  track.addEventListener('scroll', function () {
    if (!slideWidth() || !images.length) return;
    var idx = Math.round(track.scrollLeft / slideWidth());
    if (targetIdx !== null) {
      if (Math.abs(track.scrollLeft - targetIdx * slideWidth()) < 2) targetIdx = null;
      return;
    }
    if (idx !== currentIdx && idx >= 0 && idx < images.length) {
      currentIdx = idx;
      updateCarousel();
    }
  }, { passive: true });

  // The user taking over cancels a button-driven slide
  ['touchstart', 'wheel'].forEach(function (type) {
    track.addEventListener(type, function () { targetIdx = null; }, { passive: true });
  });

  // Keep the current photo in place when the window is resized or rotated
  window.addEventListener('resize', function () {
    if (!modal.classList.contains('open')) return;
    targetIdx = currentIdx;
    track.scrollTo({ left: currentIdx * slideWidth(), behavior: 'auto' });
    requestAnimationFrame(function () { targetIdx = null; });
  });

  // Close modal
  modalClose.addEventListener('click', closeModal);
  modal.addEventListener('click', function (e) {
    if (e.target === modal) closeModal();
  });

  // Keyboard: left/right arrows for carousel, escape to close
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && modal.classList.contains('open')) {
      closeModal();
    }
    if (!modal.classList.contains('open')) return;
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
    if (e.key === 'ArrowLeft') { e.preventDefault(); goTo(currentIdx - 1); }
    if (e.key === 'ArrowRight') { e.preventDefault(); goTo(currentIdx + 1); }
  });

  // Back button closes modal
  window.addEventListener('popstate', function (e) {
    if (modal && modal.classList.contains('open')) { closeModal(); return; }
  });
})();

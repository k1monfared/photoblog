// Photo carousel, used by the post popup and by feed cards
// (base lightbox provided by site_kit)
(function () {
  var MAX_DOTS = 20;  // beyond this the counter alone is clearer

  function parseList(json) {
    try { return JSON.parse(json || '[]'); } catch (e) { return []; }
  }

  // Runs a carousel inside root, which holds a .carousel-track, prev/next
  // buttons, a .carousel-counter and .carousel-dots.
  function createCarousel(root) {
    var track = root.querySelector('.carousel-track');
    var prevBtn = root.querySelector('.carousel-prev');
    var nextBtn = root.querySelector('.carousel-next');
    var dotsContainer = root.querySelector('.carousel-dots');
    var counter = root.querySelector('.carousel-counter');
    var images = [];
    var currentIdx = 0;
    var targetIdx = null;  // set while a button/key-driven slide is animating

    // Exact (possibly fractional) width; clientWidth is rounded and would drift
    function slideWidth() { return track.getBoundingClientRect().width; }

    // Load the current photo and its neighbours, so the next slide is ready
    function load() {
      for (var i = currentIdx - 1; i <= currentIdx + 1; i++) {
        var img = track.children[i] && track.children[i].querySelector('.carousel-img');
        if (img && !img.getAttribute('src')) img.src = images[i];
      }
    }

    // Free image memory
    function unload() {
      track.querySelectorAll('.carousel-img').forEach(function (img) { img.removeAttribute('src'); });
    }

    function update() {
      load();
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
      update();
      var reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      track.scrollTo({ left: idx * slideWidth(), behavior: reduced ? 'auto' : 'smooth' });
    }

    // Jump to the current photo without animating (after a resize or re-show)
    function realign() {
      if (!slideWidth()) return;
      targetIdx = currentIdx;
      track.scrollTo({ left: currentIdx * slideWidth(), behavior: 'auto' });
      requestAnimationFrame(function () { targetIdx = null; });
    }

    function buildSlide(ratio, caption, alt) {
      var slide = document.createElement('figure');
      slide.className = 'carousel-slide';
      var inner = document.createElement('div');
      inner.className = 'carousel-photo';
      inner.style.setProperty('--r', ratio);
      var img = document.createElement('img');
      img.className = 'carousel-img';
      img.alt = alt;
      img.draggable = false;
      var cap = document.createElement('figcaption');
      cap.className = 'photo-caption';
      cap.dir = 'auto';
      cap.textContent = caption;
      inner.classList.toggle('has-caption', !!caption);
      // Tap toggles captions for the whole carousel, so the state carries across photos
      inner.addEventListener('click', function () {
        if (cap.textContent) root.classList.toggle('show-captions');
      });
      inner.appendChild(img);
      inner.appendChild(cap);
      slide.appendChild(inner);
      return slide;
    }

    // Show a post's photos. data holds JSON strings: images, ratios, captions
    function show(data, alt) {
      images = parseList(data.images);
      var captions = parseList(data.captions);
      var ratios = parseList(data.ratios);
      ratios = images.map(function (_, i) { return ratios[i] || 1; });

      // Fix the stage size for this post (see style.css)
      root.style.setProperty('--r-min', Math.min.apply(null, ratios));
      root.style.setProperty('--r-max', Math.max.apply(null, ratios));

      track.innerHTML = '';
      images.forEach(function (_, i) {
        track.appendChild(buildSlide(ratios[i], captions[i] || '', alt));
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
      root.classList.toggle('multi', showDots);
      dotsContainer.classList.toggle('visible', showDots);
      counter.classList.toggle('visible', multi);

      currentIdx = 0;
      targetIdx = null;
      track.scrollLeft = 0;
      update();
    }

    prevBtn.addEventListener('click', function () { goTo(currentIdx - 1); });
    nextBtn.addEventListener('click', function () { goTo(currentIdx + 1); });

    // Follow swipes and trackpad scrolling
    track.addEventListener('scroll', function () {
      if (!slideWidth() || !images.length) return;
      if (targetIdx !== null) {
        if (Math.abs(track.scrollLeft - targetIdx * slideWidth()) < 2) targetIdx = null;
        return;
      }
      var idx = Math.round(track.scrollLeft / slideWidth());
      if (idx !== currentIdx && idx >= 0 && idx < images.length) {
        currentIdx = idx;
        update();
      }
    }, { passive: true });

    // The user taking over cancels a button-driven slide
    ['touchstart', 'wheel'].forEach(function (type) {
      track.addEventListener(type, function () { targetIdx = null; }, { passive: true });
    });

    // Keep the current photo in place when the window is resized or rotated
    window.addEventListener('resize', realign);

    return {
      show: show,
      step: function (delta) { goTo(currentIdx + delta); },
      load: load,
      unload: unload,
      realign: realign
    };
  }

  // --- Feed cards: built when they come near the screen, unloaded when far away ---

  var feedCards = document.querySelectorAll('.feed-card');
  if (feedCards.length) {
    var carousels = new Map();
    var showCard = function (card) {
      var el = card.querySelector('.feed-carousel');
      if (!el) return;
      var carousel = carousels.get(card);
      if (!carousel) {
        carousel = createCarousel(el);
        carousels.set(card, carousel);
        carousel.show(el.dataset, card.querySelector('.feed-card-title').textContent);
      } else {
        carousel.load();
        carousel.realign();
      }
    };
    if ('IntersectionObserver' in window) {
      var feedObserver = new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          if (entry.isIntersecting) showCard(entry.target);
          else if (carousels.has(entry.target)) carousels.get(entry.target).unload();
        });
      }, { rootMargin: '200% 0px' });
      feedCards.forEach(function (card) { feedObserver.observe(card); });
    } else {
      feedCards.forEach(showCard);
    }
  }

  // --- Post popup, opened from the grid ---

  var modal = document.getElementById('post-modal');
  if (!modal) return;

  var modalTitle = modal.querySelector('.modal-title');
  var modalDate = modal.querySelector('.modal-date');
  var modalPostCaption = modal.querySelector('#modal-post-caption');
  var modalTags = modal.querySelector('.modal-tags');
  var modalLink = modal.querySelector('.modal-link');
  var modalClose = modal.querySelector('.modal-close');
  var carousel = createCarousel(modal);

  function showModal(item) {
    modal.dataset.slug = item.dataset.slug || '';
    modalTitle.textContent = item.dataset.title || '';
    modalDate.textContent = item.dataset.date || '';
    // Post caption (persistent across all photos)
    var postCap = item.dataset.postCaption || item.dataset.excerpt || '';
    modalPostCaption.textContent = postCap;
    modalPostCaption.style.display = postCap ? '' : 'none';
    modalTags.innerHTML = item.dataset.tags || '';
    modalLink.href = item.dataset.url || '';

    carousel.show(item.dataset, item.dataset.title || '');
    modal.querySelector('.modal-content').scrollTop = 0;
    modal.querySelector('.modal-details').scrollTop = 0;
    modal.classList.add('open');
    document.body.style.overflow = 'hidden';
  }

  function hideModal() {
    if (!modal.classList.contains('open')) return;
    modal.classList.remove('open');
    document.body.style.overflow = '';
  }

  // While the popup is open the address bar shows the post's own link, so it can
  // be copied or reloaded. The browser's back and forward buttons follow along.
  var gridUrl = location.href;

  function postUrl(item) { return new URL(item.dataset.url || '', document.baseURI).href; }

  function openModal(item) {
    showModal(item);
    history.pushState({ modal: 'carousel', slug: item.dataset.slug }, '', postUrl(item));
  }

  // The address bar already shows the post's link, and following a link to the
  // current address would replace the grid page instead of adding to the history.
  // Put the grid's address back first, so Back returns to the open popup.
  modalLink.addEventListener('click', function (e) {
    if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    var url = modalLink.href;
    history.replaceState(history.state, '', gridUrl);
    location.assign(url);
  });

  function closeModal() {
    if (!modal.classList.contains('open')) return;
    hideModal();
    if (history.state && history.state.modal === 'carousel') history.back();
  }

  function syncToHistory() {
    var state = history.state;
    if (state && state.modal === 'editor-dialog') return;  // dialog on top of the popup
    if (!state || state.modal !== 'carousel') { hideModal(); return; }
    document.querySelectorAll('.grid-item').forEach(function (item) {
      if (item.dataset.slug !== state.slug) return;
      if (!modal.classList.contains('open') || modal.dataset.slug !== state.slug) showModal(item);
      history.replaceState(state, '', postUrl(item));
    });
  }

  // Click grid items to open modal
  document.querySelectorAll('.grid-item').forEach(function (item) {
    item.addEventListener('click', function () { openModal(item); });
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
    if (e.key === 'ArrowLeft') { e.preventDefault(); carousel.step(-1); }
    if (e.key === 'ArrowRight') { e.preventDefault(); carousel.step(1); }
  });

  if (document.querySelector('.grid-item')) {
    window.addEventListener('popstate', syncToHistory);
    window.addEventListener('pageshow', syncToHistory);
  } else {
    // Reloading with the popup open lands on the post page. Going back from there
    // only changes the address, so load the page that belongs to it.
    var loadedPath = location.pathname;
    window.addEventListener('popstate', function () {
      if (location.pathname !== loadedPath) location.reload();
    });
  }
})();

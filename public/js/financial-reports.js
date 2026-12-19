'use strict';

(function () {
  var toastTimer = null;

  function showToast(title, message, iconName) {
    var toast = document.getElementById('toastNotification');
    var titleEl = document.getElementById('toastTitle');
    var msgEl = document.getElementById('toastMessage');
    var iconEl = document.getElementById('toastIcon');
    if (!toast || !titleEl || !msgEl) return;

    titleEl.textContent = title || 'Notice';
    msgEl.textContent = message || '';
    if (iconEl && iconName) {
      iconEl.textContent = iconName;
    }

    toast.classList.remove('translate-y-[-120%]', 'opacity-0', 'pointer-events-none');
    toast.classList.add('translate-y-0', 'opacity-100');

    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toast.classList.remove('translate-y-0', 'opacity-100');
      toast.classList.add('translate-y-[-120%]', 'opacity-0', 'pointer-events-none');
    }, 3500);
  }

  window.switchReportTab = function (tabId) {
    var tabs = ['tab1', 'tab2', 'tab3', 'tab4', 'tab5'];
    var activeClass =
      'px-space-md py-space-sm flex items-center gap-space-xs font-label-md text-label-md tracking-wider transition-all cursor-pointer bg-primary-container text-on-primary-container font-semibold';
    var inactiveClass =
      'px-space-md py-space-sm flex items-center gap-space-xs font-label-md text-label-md tracking-wider transition-all cursor-pointer text-on-surface-variant hover:text-on-surface hover:bg-surface-container-low';

    tabs.forEach(function (t, index) {
      var btn = document.getElementById('navTab' + (index + 1));
      var content = document.getElementById('tabContent' + (index + 1));
      if (!btn || !content) return;
      if (t === tabId) {
        btn.className = activeClass;
        content.classList.remove('hidden');
        content.classList.add('block');
      } else {
        btn.className = inactiveClass;
        content.classList.remove('block');
        content.classList.add('hidden');
      }
    });

    var tabInput = document.getElementById('globalTabInput');
    if (tabInput) {
      tabInput.value = tabId;
    }
  };

  window.handleTimeframeChange = function (val) {
    var customBox = document.getElementById('customDateContainer');
    var errorEl = document.getElementById('customDateError');
    if (val === 'custom') {
      if (customBox) {
        customBox.classList.remove('hidden');
        customBox.classList.add('flex');
      }
      return;
    }
    if (customBox) {
      customBox.classList.remove('flex');
      customBox.classList.add('hidden');
    }
    if (errorEl) {
      errorEl.textContent = '';
      errorEl.classList.add('hidden');
    }
    var form = document.getElementById('globalFilterForm');
    if (form) form.submit();
  };

  window.applyCustomDateRange = function () {
    var startEl = document.getElementById('customStartDate');
    var endEl = document.getElementById('customEndDate');
    var errorEl = document.getElementById('customDateError');
    var startVal = startEl ? startEl.value : '';
    var endVal = endEl ? endEl.value : '';

    var message = '';
    if (!startVal || !endVal) {
      message = 'Select both custom dates before applying.';
    } else if (startVal > endVal) {
      message = 'Start date must be on or before end date.';
    }

    if (errorEl) {
      errorEl.textContent = message;
      errorEl.classList.toggle('hidden', !message);
    }
    if (message) {
      showToast('Invalid Date Range', message, 'error');
      return;
    }
    var form = document.getElementById('globalFilterForm');
    if (form) form.submit();
  };

  window.toggleAsAtDateInput = function (mode) {
    var wrapper = document.getElementById('asAtDateWrapper');
    if (!wrapper) return;
    if (mode === 'HISTORICAL') {
      wrapper.classList.remove('hidden');
      wrapper.classList.add('flex');
    } else {
      wrapper.classList.remove('flex');
      wrapper.classList.add('hidden');
    }
  };

  window.notifyCsvExport = function (sectionName) {
    showToast('CSV Export Started', 'Downloading ' + sectionName + ' CSV.', 'download');
  };
})();

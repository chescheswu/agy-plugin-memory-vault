function escAttr(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escText(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function infoTipHtml(id: string, label: string, text: string): string {
  const safeId = escAttr(id);
  const safeLabel = escAttr(label);
  return `<span class="mv-info-wrap"><button type="button" class="mv-info-btn" data-tip-id="${safeId}" aria-label="${safeLabel}" aria-expanded="false">i</button><div class="mv-info-pop" id="${safeId}" popover="hint" role="tooltip">${escText(text)}</div></span>`;
}

let initialized = false;

export function initInfoTooltips(): void {
  if (initialized) return;
  initialized = true;

  // Fallback for browsers where popover="hint" defaults to "manual"
  const probe = document.createElement('div');
  (probe as unknown as { popover: string }).popover = 'hint';
  const supportsHint = (probe as unknown as { popover: string }).popover === 'hint';

  if (!supportsHint) {
    document.addEventListener(
      'beforetoggle',
      (ev: Event) => {
        const target = ev.target as HTMLElement | null;
        const e = ev as unknown as { newState?: string };
        if (target?.classList.contains('mv-info-pop') && e.newState === 'open') {
          (target as unknown as { popover: string }).popover = 'auto';
        }
      },
      true
    );
  }

  let activePop: HTMLElement | null = null;
  let activeBtn: HTMLElement | null = null;
  let hideTimer: number | null = null;

  const clearHide = () => {
    if (hideTimer !== null) {
      window.clearTimeout(hideTimer);
      hideTimer = null;
    }
  };

  const positionPopover = (btn: HTMLElement, pop: HTMLElement) => {
    const r = btn.getBoundingClientRect();
    const popW = Math.min(280, window.innerWidth - 16);
    pop.style.width = `${popW}px`;
    const left = Math.max(8, Math.min(window.innerWidth - popW - 8, r.left + r.width / 2 - popW / 2));
    const spaceBelow = window.innerHeight - r.bottom;
    if (spaceBelow >= 110 || spaceBelow >= r.top) {
      pop.style.top = `${Math.min(window.innerHeight - 80, r.bottom + 6)}px`;
      pop.style.bottom = 'auto';
    } else {
      pop.style.top = 'auto';
      pop.style.bottom = `${Math.max(8, window.innerHeight - r.top + 6)}px`;
    }
    pop.style.left = `${left}px`;
  };

  const showTip = (btn: HTMLElement) => {
    clearHide();
    const id = btn.getAttribute('data-tip-id');
    if (!id) return;
    const pop = document.getElementById(id);
    if (!pop) return;

    if (activePop && activePop !== pop) {
      try {
        (activePop as unknown as { hidePopover?: () => void }).hidePopover?.();
      } catch {
        // ignore
      }
      activeBtn?.setAttribute('aria-expanded', 'false');
    }

    activePop = pop;
    activeBtn = btn;
    positionPopover(btn, pop);
    try {
      (pop as unknown as { showPopover?: () => void }).showPopover?.();
    } catch {
      pop.style.display = 'block';
    }
    btn.setAttribute('aria-expanded', 'true');
  };

  const scheduleHide = () => {
    clearHide();
    hideTimer = window.setTimeout(() => {
      if (activePop) {
        try {
          (activePop as unknown as { hidePopover?: () => void }).hidePopover?.();
        } catch {
          activePop.style.display = 'none';
        }
        activeBtn?.setAttribute('aria-expanded', 'false');
        activePop = null;
        activeBtn = null;
      }
    }, 160);
  };

  document.addEventListener('pointerenter', (e) => {
    const el = e.target as HTMLElement | null;
    const btn = el?.closest?.('.mv-info-btn') as HTMLElement | null;
    if (btn) {
      showTip(btn);
      return;
    }
    if (el?.closest?.('.mv-info-pop')) {
      clearHide();
    }
  }, true);

  document.addEventListener('pointerleave', (e) => {
    const el = e.target as HTMLElement | null;
    if (el?.closest?.('.mv-info-btn') || el?.closest?.('.mv-info-pop')) {
      scheduleHide();
    }
  }, true);

  document.addEventListener('focusin', (e) => {
    const btn = (e.target as HTMLElement | null)?.closest?.('.mv-info-btn') as HTMLElement | null;
    if (btn) showTip(btn);
  });

  document.addEventListener('focusout', (e) => {
    const btn = (e.target as HTMLElement | null)?.closest?.('.mv-info-btn') as HTMLElement | null;
    if (btn) scheduleHide();
  });

  document.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement | null)?.closest?.('.mv-info-btn') as HTMLElement | null;
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    const id = btn.getAttribute('data-tip-id');
    const pop = id ? document.getElementById(id) : null;
    if (!pop) return;
    const isOpen = pop.matches?.(':popover-open') || pop.style.display === 'block';
    if (isOpen && activePop === pop) {
      try {
        (pop as unknown as { hidePopover?: () => void }).hidePopover?.();
      } catch {
        pop.style.display = 'none';
      }
      btn.setAttribute('aria-expanded', 'false');
      activePop = null;
      activeBtn = null;
    } else {
      showTip(btn);
    }
  });

  document.addEventListener(
    'toggle',
    (ev: Event) => {
      const target = ev.target as HTMLElement | null;
      const e = ev as unknown as { newState?: string };
      if (!target?.classList.contains('mv-info-pop')) return;
      if (e.newState === 'closed' && activePop === target) {
        activeBtn?.setAttribute('aria-expanded', 'false');
        activePop = null;
        activeBtn = null;
      }
    },
    true
  );
}

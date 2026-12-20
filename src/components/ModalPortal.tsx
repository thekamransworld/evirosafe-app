import React from 'react';
import { createPortal } from 'react-dom';

/**
 * Draws a modal under <body>, in one layer above the app, instead of where it sits in the page.
 *
 * `position: fixed` is measured against the nearest ancestor that has a transform, filter, backdrop-filter, will-change or
 * contain (not against the window), and it is stacked inside the nearest ancestor that forms a stacking context. A page inside
 * an animation, or a card with a blur, therefore pinned its modals to the page: the dark layer stopped short of the sidebar
 * and the top bar, or the dialog sat under them. Under <body> no ancestor of the page can do that.
 *
 * The layer is z-110: above the sidebar and the phone's bottom bar (z-100), below the toasts (z-200). Inside the layer the
 * order of opening decides: a dialog opened from a dialog is later in <body> and so on top, whatever z-index either carries.
 *
 * Events and context pass through a portal as they did. Without a document (the tests render screens to a string) the
 * children are drawn in place. Every full-screen overlay must be inside one: tests/modals.layout.test.ts checks.
 */
export const ModalPortal: React.FC<{ children?: React.ReactNode }> = ({ children }) => {
  if (typeof document === 'undefined') return <>{children}</>;
  return createPortal(<div className="relative z-[110]" data-modal-layer="">{children}</div>, document.body);
};

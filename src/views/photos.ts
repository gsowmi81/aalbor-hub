// Photos (George, 2 Dec 2026): up to twelve in one send, sent one at a time by hub.js, and more can be
// added afterwards to a flag, a log entry or an install.
import { html, Html } from '../web/html.js';
import { MAX_PHOTOS, MAX_PHOTOS_TOTAL } from '../web/upload.js';

/** The file box on a form that takes photos. No capture attribute: phones offer the library as well as the camera. */
export function photoInput(label = 'Photos'): Html {
  return html`<label class="f">${label} (up to ${MAX_PHOTOS}; you can add more after)<input type="file" name="photo" accept="image/*" multiple></label>`;
}

/** "Add photos" under something already sent. With hub.js, choosing the photos sends them; without it, the button does. */
export function morePhotos(action: string, back: string, have: number, label = 'Add photos'): Html {
  if (have >= MAX_PHOTOS_TOTAL) return html``;
  return html`<form class="morephotos" method="post" action="${action}" enctype="multipart/form-data" data-photos data-photos-to="${action}">
    <input type="hidden" name="back" value="${back}">
    <label class="btn small">${label}<input class="sr-only" type="file" name="photo" accept="image/*" multiple required></label>
    <button class="btn small primary nojs" type="submit">Send</button>
  </form>`;
}

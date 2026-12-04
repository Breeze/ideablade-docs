import { Component, effect, inject } from '@angular/core';
import { Router } from '@angular/router';
import { Sources } from './sources';

/** Goes to the first source, or to adding one when there are none. */
@Component({
  selector: 'app-home',
  template: '',
})
export class Home {
  constructor() {
    const sources = inject(Sources);
    const router = inject(Router);
    effect(() => {
      if (!sources.isLoaded()) return;
      const first = sources.list()[0];
      void router.navigate(first ? ['/sources', first.id] : ['/sources/new'], { replaceUrl: true });
    });
  }
}

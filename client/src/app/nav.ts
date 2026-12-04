import { Component, inject } from '@angular/core';
import { RouterLink, RouterLinkActive } from '@angular/router';
import { errorMessage } from './api';
import { Sources } from './sources';

/** The left navigation: the sources, then what isn't about one source. */
@Component({
  selector: 'app-nav',
  imports: [RouterLink, RouterLinkActive],
  templateUrl: './nav.html',
})
export class Nav {
  protected readonly sources = inject(Sources);
  protected readonly errorMessage = errorMessage;
}

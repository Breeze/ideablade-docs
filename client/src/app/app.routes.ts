import { Routes } from '@angular/router';
import { Home } from './home';
import { Ingestion } from './ingestion';
import { Pages } from './pages';
import { Search } from './search';
import { SourceForm } from './source-form';
import { SourcePage } from './source-page';
import { Users } from './users';

export const routes: Routes = [
  { path: '', pathMatch: 'full', component: Home },
  { path: 'sources/new', component: SourceForm, title: 'Add a source - IdeaBlade docs' },
  {
    // The screens of one source. Its id reaches each of them as an input.
    path: 'sources/:id',
    component: SourcePage,
    children: [
      { path: '', pathMatch: 'full', redirectTo: 'ingestion' },
      { path: 'ingestion', component: Ingestion, title: 'Ingestion - IdeaBlade docs' },
      { path: 'pages', component: Pages, title: 'Pages - IdeaBlade docs' },
      { path: 'search', component: Search, title: 'Search - IdeaBlade docs' },
      { path: 'settings', component: SourceForm, title: 'Source settings - IdeaBlade docs' },
    ],
  },
  { path: 'search', component: Search, title: 'Search - IdeaBlade docs' },
  { path: 'users', component: Users, title: 'Users - IdeaBlade docs' },
  // The App component handles the return from signing in.
  { path: 'callback', children: [] },
  { path: '**', redirectTo: '' },
];

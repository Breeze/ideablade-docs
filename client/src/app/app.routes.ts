import { Routes } from '@angular/router';
import { Ingestion } from './ingestion';
import { Pages } from './pages';
import { Search } from './search';
import { Users } from './users';

export const routes: Routes = [
  { path: 'ingestion', component: Ingestion, title: 'Ingestion - IdeaBlade docs' },
  { path: 'pages', component: Pages, title: 'Pages - IdeaBlade docs' },
  { path: 'search', component: Search, title: 'Search - IdeaBlade docs' },
  { path: 'users', component: Users, title: 'Users - IdeaBlade docs' },
  // The App component handles the return from signing in.
  { path: 'callback', children: [] },
  { path: '**', redirectTo: 'ingestion' },
];

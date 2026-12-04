import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { App } from './app';
import { Auth, apiUrl, authInterceptor } from './auth';
import { Ingestion } from './ingestion';

const settle = () => new Promise((resolve) => setTimeout(resolve));

function setUp(token: string | null) {
  const auth = { getToken: vi.fn(async () => token), signIn: vi.fn(async () => undefined), signOut: vi.fn() };
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      provideHttpClient(withInterceptors([authInterceptor])),
      provideHttpClientTesting(),
      { provide: Auth, useValue: auth },
    ],
  });
  return { auth, http: TestBed.inject(HttpTestingController) };
}

describe('App', () => {
  it('signs in when there is no token, without calling the API', async () => {
    const { auth, http } = setUp(null);
    TestBed.createComponent(App).detectChanges();
    await settle();
    expect(auth.signIn).toHaveBeenCalled();
    http.expectNone(`${apiUrl}/me`);
  });

  it('signs in again when the API refuses the token', async () => {
    const { auth, http } = setUp('expired');
    TestBed.createComponent(App).detectChanges();
    await settle();
    const request = http.expectOne(`${apiUrl}/me`);
    expect(request.request.headers.get('Authorization')).toBe('Bearer expired');
    request.flush(null, { status: 401, statusText: 'Unauthorized' });
    await settle();
    expect(auth.signIn).toHaveBeenCalled();
  });

  it('shows a user who is not an administrator that they have no access', async () => {
    const { http } = setUp('token');
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    await settle();
    http.expectOne(`${apiUrl}/me`).flush({ name: 'reader@example.test', isAdmin: false });
    await settle();
    fixture.detectChanges();
    const text = (fixture.nativeElement as HTMLElement).textContent;
    expect(text).toContain('No access');
    expect(text).not.toContain('Ingestion');
  });
});

describe('Ingestion', () => {
  it('offers to remove pages only when a run was refused for that', async () => {
    const run = {
      id: 1, sourceId: 7, kind: 'Update', status: 'Failed', startedBy: 'admin', createdAt: '2026-01-01T00:00:00Z',
      pagesAdded: 0, pagesChanged: 0, pagesRemoved: 50, chunksEmbedded: 0, chunksReused: 0,
      changes: [], error: 'Refused', requiresRemovalApproval: true,
    };
    for (const requiresRemovalApproval of [true, false]) {
      TestBed.resetTestingModule();
      const { http } = setUp('token');
      const fixture = TestBed.createComponent(Ingestion);
      fixture.componentRef.setInput('id', '7');
      fixture.detectChanges();
      await settle();
      http.expectOne(`${apiUrl}/sources/7/runs`).flush([{ ...run, requiresRemovalApproval }]);
      await settle();
      fixture.detectChanges();
      const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
      expect(text.includes('Remove the pages')).toBe(requiresRemovalApproval);
    }
  });
});

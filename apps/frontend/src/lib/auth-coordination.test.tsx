// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AuthProvider, useAuth } from "./auth-context";
import { __resetSessionGateForTests, changeSession, getAccessToken, replaceSession, REFRESH_TIME_LIMIT_MS } from "./api-client";

vi.hoisted(() => { delete process.env.NEXT_PUBLIC_DEV_USER_ID; });
const A = { userId: "person-a", tenantId: "tenant-a", email: "a@example.test", displayName: "A", role: "member" as const };
const B = { ...A, userId: "person-b", email: "b@example.test" };
const jwt = (person = A) => `header.${btoa(JSON.stringify({ sub: person.userId, tid: person.tenantId }))}.signature`;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
let auth: ReturnType<typeof useAuth>;
function Probe({ onReady }: { onReady: (value: ReturnType<typeof useAuth>) => void }) { onReady(useAuth()); return null; }
async function signedIn() {
  const fetcher = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async (input) => String(input).endsWith("/me") ? json(A) : json({ accessToken: jwt() }));
  vi.stubGlobal("fetch", fetcher);
  render(<AuthProvider><Probe onReady={(value) => { auth = value; }} /></AuthProvider>);
  await waitFor(() => expect(auth.user?.userId).toBe(A.userId));
  fetcher.mockReset();
  return fetcher;
}
beforeEach(() => { __resetSessionGateForTests(); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

// This fake applies a cookie at header delivery. Its JSON body is independent
// and can even settle after abort. It models timing, not browser networking.
function delayedBody(cookieJar: { value: string }, cookie: string) {
  const body = deferred<unknown>();
  cookieJar.value = cookie;
  return { body, response: { ok: true, status: 200, json: () => body.promise } as Response };
}

it.each([B, { ...A, tenantId: "tenant-b" }, { ...B, tenantId: "tenant-b" }])("rejects every successful refresh for $userId/$tenantId after a timeout", async (other) => {
  const fetcher = await signedIn();
  const pending = delayedBody({ value: "" }, "rotated-A");
  fetcher.mockResolvedValueOnce(pending.response).mockResolvedValueOnce(json({ accessToken: jwt(other) }));
  vi.useFakeTimers();
  let refresh!: Promise<string | null>;
  await act(async () => { refresh = auth.refreshToken(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(REFRESH_TIME_LIMIT_MS); expect(await refresh).toBeNull(); });
  expect(auth.user).toBeNull();
  expect(getAccessToken()).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(2);
  await act(async () => { pending.body.resolve({ accessToken: jwt() }); });
  expect(getAccessToken()).toBeNull();
});

it("signs out with the cookie delivered by refresh headers while its body hangs", async () => {
  const fetcher = await signedIn();
  const jar = { value: "old-cookie" };
  const body = deferred<unknown>();
  const cookies: string[] = [];
  fetcher.mockImplementation(async (url) => {
    if (String(url).endsWith("/refresh")) {
      cookies.push(jar.value);
      jar.value = "rotated-cookie";
      return { ok: true, json: () => body.promise } as Response;
    }
    cookies.push(jar.value);
    jar.value = "";
    return json({});
  });
  let refresh!: Promise<string | null>;
  await act(async () => { refresh = auth.refreshToken(); });
  expect(jar.value).toBe("rotated-cookie");
  await act(async () => { await auth.logout(); expect(await refresh).toBeNull(); });
  expect(cookies).toEqual(["old-cookie", "rotated-cookie"]);
  await act(async () => { body.resolve({ accessToken: jwt() }); });
  expect(getAccessToken()).toBeNull();
  expect(jar.value).toBe("");
});

it.each(["direct", "revoked-cookie"])("checks both person and tenant on %s refresh successes", async (path) => {
  const fetcher = await signedIn();
  if (path === "revoked-cookie") fetcher.mockResolvedValueOnce(json({ error: "session_revoked" }, 401));
  fetcher.mockResolvedValueOnce(json({ accessToken: jwt(B) }));
  await act(async () => { expect(await auth.refreshToken()).toBeNull(); });
  expect(auth.user).toBeNull();
  expect(getAccessToken()).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(path === "direct" ? 1 : 2);
});

it("retries a revoked cookie only once and accepts the same identity", async () => {
  const fetcher = await signedIn();
  fetcher.mockResolvedValueOnce(json({ error: "token_revoked" }, 401)).mockResolvedValueOnce(json({ accessToken: jwt() }));
  await act(async () => { expect(await auth.refreshToken()).toBe(jwt()); });
  expect(auth.user?.userId).toBe(A.userId);
  expect(fetcher).toHaveBeenCalledTimes(2);
  fetcher.mockReset().mockResolvedValue(json({ error: "token_revoked" }, 401));
  await act(async () => { expect(await auth.refreshToken()).toBeNull(); });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("ignores a stale refresh without clearing the newer person or token", async () => {
  const fetcher = await signedIn();
  const body = deferred<unknown>();
  fetcher.mockResolvedValueOnce({ ok: true, json: () => body.promise } as Response).mockResolvedValue(json(B));
  let refresh!: Promise<string | null>;
  await act(async () => { refresh = auth.refreshToken(); });
  const staleComplete = auth.completeLogin;
  await act(async () => { await staleComplete(jwt(B)); });
  await act(async () => { body.resolve({ accessToken: jwt() }); await refresh; });
  expect(auth.user?.userId).toBe(B.userId);
  expect(getAccessToken()).toBe(jwt(B));
});


it("does not run the installer of a stale session-change result", async () => {
  const install = vi.fn(() => jwt());
  await act(async () => {
    await changeSession(async () => {
      queueMicrotask(() => { replaceSession(jwt(B)); });
      return { accessToken: jwt() };
    }, install);
  });
  expect(install).not.toHaveBeenCalled();
  expect(getAccessToken()).toBe(jwt(B));
});

it.each([B, { ...A, tenantId: "tenant-b" }, { ...B, tenantId: "tenant-b" }])("refreshes the new identity $userId/$tenantId before its account loads", async (person) => {
  const fetcher = await signedIn();
  const me = deferred<Response>();
  fetcher.mockImplementation(async (url) => String(url).endsWith("/me") ? me.promise : json({ accessToken: jwt(person) }));
  let signIn!: Promise<boolean>;
  await act(async () => { signIn = auth.completeLogin(jwt(person)); });
  expect(auth.user?.userId).toBe(A.userId);
  expect(getAccessToken()).toBe(jwt(person));
  await act(async () => { expect(await auth.refreshToken()).toBe(jwt(person)); });
  await act(async () => { me.resolve(json(person)); expect(await signIn).toBe(true); });
  expect(auth.user).toEqual(person);
  expect(getAccessToken()).toBe(jwt(person));
});

it("rejects a refresh for the former person while the new account loads", async () => {
  const fetcher = await signedIn();
  const me = deferred<Response>();
  fetcher.mockImplementation(async (url) => String(url).endsWith("/me") ? me.promise : json({ accessToken: jwt(A) }));
  let signIn!: Promise<boolean>;
  await act(async () => { signIn = auth.completeLogin(jwt(B)); });
  await act(async () => { expect(await auth.refreshToken()).toBeNull(); });
  await act(async () => { me.resolve(json(B)); expect(await signIn).toBe(false); });
  expect(auth.user).toBeNull();
  expect(getAccessToken()).toBeNull();
});

it("keeps sign-out when the account of the sign-in loads late", async () => {
  const fetcher = await signedIn();
  const me = deferred<Response>();
  fetcher.mockImplementation(async (url) => String(url).endsWith("/me") ? me.promise : json({}));
  let signIn!: Promise<boolean>;
  await act(async () => { signIn = auth.completeLogin(jwt(B)); });
  await act(async () => { await auth.logout(); });
  await act(async () => { me.resolve(json(B)); expect(await signIn).toBe(false); });
  expect(auth.user).toBeNull();
  expect(getAccessToken()).toBeNull();
});

it.each([A, B, { ...B, tenantId: "tenant-b" }])("checks the new identity after a provider remount against $userId/$tenantId", async (refreshed) => {
  const fetcher = await signedIn();
  const firstMe = deferred<Response>();
  let meCalls = 0;
  fetcher.mockImplementation(async (url) => {
    if (String(url).endsWith("/refresh")) return json({ accessToken: jwt(refreshed) });
    meCalls++;
    return meCalls === 1 ? firstMe.promise : json(refreshed);
  });
  let signIn!: Promise<boolean>;
  await act(async () => { signIn = auth.completeLogin(jwt(B)); });
  expect(meCalls).toBe(1);
  expect(getAccessToken()).toBe(jwt(B));
  cleanup();
  render(<AuthProvider><Probe onReady={(value) => { auth = value; }} /></AuthProvider>);
  await waitFor(() => expect(auth.isLoading).toBe(false));
  const accepted = refreshed.userId === B.userId && refreshed.tenantId === B.tenantId;
  expect(auth.user).toEqual(accepted ? B : null);
  expect(getAccessToken()).toBe(accepted ? jwt(B) : null);
  await act(async () => { firstMe.resolve(json(B)); await signIn; });
  expect(auth.user).toEqual(accepted ? B : null);
  expect(getAccessToken()).toBe(accepted ? jwt(B) : null);
});

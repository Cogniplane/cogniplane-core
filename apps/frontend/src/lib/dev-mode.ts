/**
 * The identity of a development build that uses `AUTH_MODE=dev-headers`: the
 * API client sends it in headers. Such a build has no sign-in and no accounts.
 */
export const DEV_USER_ID = process.env.NEXT_PUBLIC_DEV_USER_ID;
export const DEV_TENANT_ID = process.env.NEXT_PUBLIC_DEV_TENANT_ID ?? "local-dev-tenant";
export const DEV_MODE = Boolean(DEV_USER_ID);

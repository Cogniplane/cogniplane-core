"use client";
import { useQuery, useMutation } from "@tanstack/react-query";
import { DeviceSettingsSchema } from "@cogniplane/shared-types";
import { requestJson, isStepUpCancelled } from "../lib/api-client";
import { useAuth } from "../lib/auth-context";
import { Button } from "./ui/button";

export function DeviceSettings() {
  const { user } = useAuth();
  const url = "/me/security/devices";
  const query = useQuery({
    queryKey: ["devices", user?.tenantId, user?.userId],
    queryFn: ({ signal }) => requestJson(url, DeviceSettingsSchema, { signal, cache: "no-store" }),
    enabled: !!user,
    gcTime: 0,
    refetchOnWindowFocus: "always",
    retry: false
  });
  const change = useMutation({
    mutationFn: (body: { revoke: string } | { enabled: boolean }) =>
      requestJson(url, DeviceSettingsSchema, { method: "POST", body: JSON.stringify(body) }),
    onSettled: async () => {
      await query.refetch();
    }
  });
  const data = query.data;
  return (
    <section className="space-y-3 text-sm">
      <h3 className="text-lg font-semibold">Signed-in devices</h3>
      {query.isError ? (
        <button className="underline" onClick={() => void query.refetch()}>
          Could not check devices. Retry
        </button>
      ) : (
        data && (
          <>
            <ul className="divide-y">
              {data.devices.map((d) => (
                <li className="flex flex-wrap items-center justify-between gap-2 py-2" key={d.id}>
                  <div>
                    {d.browser} · {d.current ? "This device" : d.active ? "Active" : "Ended"}
                    <p>Signed in {new Date(d.startedAt).toLocaleString()}</p>
                  </div>
                  {d.active && !d.current && (
                    <Button
                      variant="outline"
                      disabled={change.isPending}
                      onClick={() => change.mutate({ revoke: d.id })}
                    >
                      Sign out device
                    </Button>
                  )}
                </li>
              ))}
            </ul>
            {(data.enabled || data.available) && (
              <>
                <h3 className="text-lg font-semibold">Email code</h3>
                <p>
                  Check your email after your password. You must still use your usual authenticator or passkey when
                  required.
                </p>
                <Button
                  variant="outline"
                  disabled={change.isPending}
                  onClick={() => change.mutate({ enabled: !data.enabled })}
                >
                  {data.enabled ? "Turn off" : "Turn on"} email codes
                </Button>
              </>
            )}
          </>
        )
      )}
      {query.isPending && <p role="status">Checking devices…</p>}
      {change.isSuccess && <p role="status">Security settings updated.</p>}
      {change.isError && !isStepUpCancelled(change.error) && (
        <p role="alert">Could not confirm the change. Check the current settings.</p>
      )}
    </section>
  );
}

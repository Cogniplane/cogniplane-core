import type { getProjectAccess } from "@/lib/project-api";

export type ProjectAccess = Awaited<ReturnType<typeof getProjectAccess>>;
export type ProjectMember = ProjectAccess["members"][number];
export type ProjectRole = ProjectMember["role"];
export type MemberChange = { member: ProjectMember; role: ProjectRole | null };

export const PROJECT_ROLES: readonly ProjectRole[] = ["owner", "editor", "viewer"];
const ROLE_PHRASE: Record<ProjectRole, string> = {
  owner: "an owner, who can manage the settings, access, and sharing of the project",
  editor: "an editor, who can work with sessions and files but cannot manage the project",
  viewer: "a viewer, who can read the project but cannot change it"
};

/** The warning before the last owner leaves or loses the role. The backend
 *  allows it after this warning (`confirmNoOwner`), and an organization admin
 *  can assign an owner later. */
export const NO_OWNER_WARNING =
  "The project will have no owner. An organization admin can assign one later. " +
  "Until then, nobody can change owner-only settings, such as access and sharing. " +
  "The other members keep their access.";

export function memberName(member: Pick<ProjectMember, "displayName" | "email" | "userId">): string {
  return member.displayName?.trim() || member.email?.trim() || member.userId;
}

/** True when the change takes the role of the only owner in `members`. The
 *  backend counts an owner the same way: an explicit owner who is still in the
 *  organization. The list can be stale, so the backend counts again. */
export function leavesNoOwner(members: readonly ProjectMember[], change: MemberChange): boolean {
  if (change.member.role !== "owner" || change.role === "owner") return false;
  return members.filter((member) => member.role === "owner").length === 1;
}

export type MemberChangeNotice = {
  title: string;
  details: string[];
  /** Set when the project has no owner after the change. */
  noOwnerWarning: string | null;
  /** Sent as `confirmNoOwner`: true when the dialog shows the warning. */
  confirmNoOwner: true | undefined;
  /** The access that other grants still give. The backend asks for it. */
  confirmRetainedRole: "viewer" | "editor" | undefined;
  confirmLabel: string;
};

/** The text of the confirmation for one change of a member. `self` is true
 *  when the member is the person who looks at the page. `backendNoOwner` is
 *  true after the backend refused the change because no other owner stays
 *  (409 `project_no_owner_confirmation_required`). */
export function describeMemberChange(
  access: Pick<ProjectAccess, "visibility" | "organizationRole" | "members">,
  change: MemberChange,
  self: boolean,
  { backendNoOwner = false }: { backendNoOwner?: boolean } = {}
): MemberChangeNotice {
  const { member, role } = change;
  const name = memberName(member);
  const noOwner = backendNoOwner || leavesNoOwner(access.members, change);
  const org = access.visibility === "organization" ? access.organizationRole : undefined;
  const baseline = member.otherRole === "editor" ? "editor" : org ?? member.otherRole;
  const retained = role === null || (role === "viewer" && baseline === "editor") ? baseline : undefined;
  const details: string[] = [];
  if (role === null) details.push(self ? "You lose your own role in this project." : `${name} loses their role in this project.`);
  else details.push(`${self ? "You" : name} will be ${ROLE_PHRASE[role]}.`);
  if (!noOwner && self && member.role === "owner" && role !== "owner") {
    details.push("You will no longer be able to manage this project.");
  }
  if (retained && retained !== org) {
    details.push(`Other grants still give ${self ? "you" : name} ${retained === "editor" ? "edit" : "view"} access.`);
  } else if (retained) {
    details.push(
      `Organization sharing still gives everyone in the organization ${access.organizationRole === "editor" ? "edit" : "view"} access, including ${self ? "you" : name}.`
    );
  }
  return {
    title: role === null
      ? self ? "Leave this project?" : `Remove ${name} from this project?`
      : self ? `Change your role to ${role}?` : `Change ${name} to ${role}?`,
    details,
    noOwnerWarning: noOwner ? NO_OWNER_WARNING : null,
    confirmNoOwner: noOwner ? true : undefined,
    confirmRetainedRole: retained,
    confirmLabel: role === null ? (self ? "Leave project" : "Remove member") : "Change role"
  };
}

# Cogniplane v2

These terms describe the [planned shared workspace](docs/v2/README.md).
The [current architecture](docs/architecture/overview.md) describes the shipping product.

## People

**Installation**\
A deployment that hosts one or more isolated **organizations**.

**Organization**\
The owner of the work and data of its **members**. A personal workspace for a sole operator is an organization with one member.

**Account**\
A person's enduring identity in one **installation**. Changing a name, email or sign-in method preserves that identity.

**Membership**\
The relationship between an **account** and its one **organization**. A **member** is a person with that relationship.

**Platform administrator**\
A person who operates an **installation**. This responsibility is distinct from owning an **organization**.

**Team**\
A group of **members** within an **organization**. A manager can administer the group without joining it.

**Permission set**\
A named collection of capabilities, such as Consumer, Contributor or Builder.

**Grant**\
An assignment of specific rights on a **resource** to a person, **team** or **application**. It can have an end date.

**Principal**\
The person, **application** or system actor whose authority an operation uses. The person who initiated the operation may differ.

## Work and information

**Resource**\
An item people can find, use or manage, such as a **project**, **dataset**, **application** or **report**.

**Maintainer**\
A person or **team** accountable for keeping a **resource** useful and responding to problems. The **organization** retains ownership.

**Project**\
A place to collaborate on an objective. It can contain conversations and files and refer to independently managed **resources**.

**Dataset**\
A managed source of information with identifiable versions called snapshots. Its **data owner** decides who can use it and which results may reach a wider **audience**.

**Application**\
An organization-owned business capability. It can use **datasets**, produce **reports**, collect input or carry out approved actions.

**Release**\
An immutable version of an **application** with its calculation, inputs, output definition and intended actions.

**Mandate**\
The authority for an **application** to operate under defined conditions. A **run** is one execution of a **release** under that authority.

**Audience**\
The people eligible to receive particular information. A fixed list captures named recipients. A team audience follows current membership.

**Publication contract**\
The approved terms for distributing a defined result of a **release** to an **audience**.

**Publication**\
A result made available under a **publication contract**. To *share* is to grant rights to an existing **resource**. To *publish* is to authorize a result for an **audience**.

**Report**\
A reader's view of a published result, including its meaning, freshness and **maintainer**.

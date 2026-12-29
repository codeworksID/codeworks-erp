# Several companies in one install

One install can hold more than one company, for example a shop and a distributor, or
two businesses in different countries. You switch between them from the top bar. If you
have only one company, nothing changes.

## What is separate and what is shared

Each company has its own customers, suppliers, items, stock, accounts, documents,
numbering, settings, taxes, base currency, email setup and activity log. Each one is
stored in its own database file, so records of one company cannot appear in another.

Only people are shared. Someone signs in once, with one username and password, and sees
the companies they were added to. The language is a choice of the PC, not of the company.

## The main company

The data that was there first belongs to company 1, the main company. It cannot be
removed. Some actions cover the whole install, so they need an administrator of the main
company:

- creating a company;
- backups, restores and off-site copies;
- the support bundle, updates, and signing in without a password.

A new install starts with the name "Company 1". The first name you enter in the company
profile replaces it.

## Creating a company

1. Open the company menu in the top bar and choose Manage companies.
2. Choose New company. Enter a name, the country, the base currency, the time zone and
   the month the fiscal year starts.
3. Open the new company from the company menu.

It starts empty, with the starter accounts and the taxes of its country. You are its
administrator; nobody else has access yet. The country and base currency cannot change
after the first document. Numbering starts again at 1.

## Switching

Choose a company in the menu. The window reloads and shows that company. The next time
you sign in, you return to the company you used last.

Anything typed but not saved is lost when you switch, the same as when you close a page.

## People and roles

A role belongs to one company: a person can be an administrator in one, staff in another
and have no access to a third. The Users page works on the company that is open.

- **New user** adds the person to the open company only.
- **Add to this company** gives someone from another company access, with a role.
- **Remove from this company** takes the access away. It is refused for the last
  administrator of a company, and for someone who belongs to no other company: deactivate
  that account instead.

Changing a role or removing someone signs them out at once.

A name, a password and the active switch belong to the person, not to a company. If
someone works in two companies, only an administrator of both can change these. An
administrator of one company can always change the role in that company.

Owners of leads, deals and activities, and the user linked to an employee, must belong to
the open company.

## Backups and restores

A backup always contains every company, and a restore brings them all back together to
the moment of the backup. Nothing is deleted: the files that were replaced stay next to
the new ones, with `.bak-pre-restore` in their name.

- A backup made before a company existed restores without that company. Its file is kept
  as `.bak-pre-restore`.
- If the file of a company is missing, that company shows as unavailable and backups stop
  with an error, so that no backup silently leaves a company out.

## Where the files are

The files are in `%APPDATA%\com.codeworks.erp.desktop`, the data folder of the app.

| File | Contents |
| --- | --- |
| `erp.db` | Company 1, all users and the list of companies |
| `companies/company-2.db`, `company-3.db`, ... | The other companies |
| `exports/company-2/`, ... | Files saved by the other companies |

## What is not included

There are no documents between companies, no shared customers or items, and no combined
reports. A company cannot be deleted or archived.

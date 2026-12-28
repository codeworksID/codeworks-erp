# CRM and attendance

The CRM follows a sale from the first contact to a quotation. Attendance records
working days and hours. Both can be switched on or off under Settings, Modules.

## Who sees what in the CRM

- Staff see only their own leads and deals. They also see activities assigned to
  them and activities on their own leads and deals.
- Administrators see everything and can give a lead or a deal to another user.
- A record you may not see behaves as if it did not exist.

## Pipeline stages

The pipeline starts with four stages: New, Qualified, Proposal and Negotiation.
An administrator can rename, reorder and add stages in the Stages tab. A stage is
switched off instead of deleted. A stage with open deals can't be switched off, and
at least one stage stays active.

## From lead to deal

1. In Leads, add the person or company. Only the contact name is required.
2. Choose New deal on the lead. The lead becomes Converted.
3. Enter the expected value and, if you know them, the items.
4. Use Move to on the pipeline as the deal progresses.

A disqualified lead can't get a new deal until its status changes. A lead with open
deals can't be deleted.

## Winning or losing a deal

Winning a deal does the following in one step:

1. It uses the deal's customer, or the lead's customer. If there is none, it creates
   a customer from the lead's company, email and phone.
2. It creates a draft quotation with the deal's items. Without items, the quotation
   uses the expected value. Clear "Create draft quotation" to skip this.

If any part fails, nothing is created. A won deal can't be changed or deleted.

Losing a deal asks for a reason. A lost deal can be reopened from the Deals tab.

## Activities and reminders

An activity is a call, a meeting or a task with a due time. It can belong to a lead
or to a deal. It appears in the bell of the person it is assigned to at the reminder
time, or at the due time when there is no reminder. Tick it when it is done.

## Linking users to employees

A user can clock in only when an administrator has linked them to an active employee
under Attendance, People. Employees are added under Payroll. One user belongs to one
employee at most.

## Clocking in and out

In My attendance, press Clock in when you start and Clock out when you finish. Each
employee has one record per day. The day follows the company's time zone.

A shift that runs past midnight can't be clocked out in the app the next day. An
administrator adds the clock-out in Records.

## Importing punches from a machine

Export the punches of the fingerprint or face machine as a CSV file:

```text
employee_code,date,time
EMP-001,2027-01-04,08:01
EMP-001,2027-01-04,17:05
```

- The separator can be a comma or a semicolon. Other columns are ignored.
- The date is `YYYY-MM-DD`. The time is `HH:MM` or `HH:MM:SS`, in the company's time
  zone.
- The code must match an active employee. Upper and lower case are the same.
- The first punch of a day is the clock-in and the last is the clock-out. A single
  punch is a clock-in only.
- Punches are combined with what is already recorded for that day, so importing the
  same file twice changes nothing.
- Rows that can't be used are listed with the reason. The other rows are imported.
- One file holds at most 20,000 rows.

## Correcting a day

An administrator can add, change or delete a day in Records. A clock-out earlier than
the clock-in counts as the next day. A corrected day is marked Correction, and a later
import never overwrites it.

## Monthly report

The report shows, per employee, the days present, the days without a clock-out and the
total hours. Days without a clock-out add no hours. It can be downloaded as CSV.
Attendance does not change payroll.

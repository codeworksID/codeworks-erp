# Leave, expense claims and cash advances

Employees ask for days off and claim back what they paid for the company.
Administrators approve, pay and keep the settings. Both screens belong to the same
module as Attendance and are switched on or off under Settings, Modules.

## Who sees what

- A user must be linked to an employee first (Attendance, People).
- Staff see only their own requests, balances, claims, receipts and advances. Any other
  record behaves as if it did not exist.
- Administrators see everything and can enter a request or a claim for any active
  employee.
- Waiting requests and claims show up in the bell of every administrator.

## Leave types and days

Annual, sick and unpaid leave are ready to use. In Types, an administrator can rename,
reorder, add and switch off types, and set whether a type is paid. A type is never
deleted.

A type that counts days has a yearly balance. The days come from the first of these
that is set:

1. the days entered for that employee and year in Days per employee;
2. the days per year of the type;
3. for annual leave only, the annual leave on the employee's payroll record.

Days left are the yearly days minus approved leave and minus leave that waits for
approval. Leave counts in the year it starts. Unused days are not carried over.

## Requesting leave

1. In My leave, choose Request leave, then the type and the dates.
2. Check the number of days. It starts as the calendar days, so take out weekends and
   holidays. Half days are allowed.
3. Send the request.

Start and end must be in the same year. A request is refused when it overlaps other
leave or when not enough days are left.

## Approving leave

In Approvals, an administrator approves or rejects each request, with a note if needed.
Staff can cancel a request until it is approved. An administrator can also cancel
approved leave, unless a payroll run has already deducted it.

## Unpaid leave and payroll

The Payroll tab has one switch: Deduct approved unpaid leave in payroll. It is off at
first, and payroll then ignores leave.

- The switch counts at the moment of approval. Unpaid leave approved while it is off is
  never deducted.
- The next payroll run fills in the days as unpaid days, for leave that starts in that
  month or earlier. The deduction is the monthly wage, divided by the work days per
  month in the payroll settings, times the unpaid days.
- Each request is deducted once. Deleting or voiding the run releases it for the next
  run.
- One run takes at most 31 unpaid days per employee. What does not fit waits for the
  next run.
- When an unpaid request of more than 31 days is approved, it is split into one part per
  month, each with its share of the days. Every payroll run then deducts its own month,
  and a later part can still be cancelled on its own.

## Expense categories

Before anyone can claim, an administrator adds categories such as Travel or Meals. Each
category belongs to one expense account. A changed account applies to claims approved
after the change. A category that is no longer needed is switched off.

## Writing a claim

1. In My claims, choose New claim and say what it was for.
2. Add one line per receipt: date, category and the amount on the receipt, tax
   included. If you choose a tax code, the tax inside the amount is worked out.
3. Save the draft, then attach photos or scans of the receipts.
4. Submit the claim.

A draft can be changed or deleted. A submitted claim can only be withdrawn. After the
decision, staff can no longer add receipts.

## Approving a claim

An administrator opens the claim, checks the receipts and approves or rejects it.
Approval books the claim on the chosen date:

- the amount without tax goes to the expense account of each category;
- the tax goes to the purchase tax account of the tax code;
- what a cash advance covers comes off account 1260, Employee Cash Advances;
- the rest is owed to the employee on account 2330, Employee Reimbursements Payable.

A date in a closed period is refused.

## Paying a claim

Approved claims that are still owed are listed in To pay. Choose the cash or bank
account and the date. A claim that an advance covers in full counts as paid at once.

## Cash advances

An advance is money given to an employee before it is spent. It moves from the cash or
bank account to account 1260.

- The employee picks the advance on a claim. Approval uses the advance first, and only
  the difference is paid out.
- Take back books unused money into a cash or bank account.
- An advance closes when nothing is left of it.

## Voiding

Voiding reverses the entries and keeps the record.

- A voided claim reverses its payment too, and gives the used amount back to the
  advance. A closed advance opens again.
- An advance can be voided only while none of it was used or returned.

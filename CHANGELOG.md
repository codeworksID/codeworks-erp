# Changelog

## Unreleased

- **The app can be built for the Mac**, with Apple silicon or Intel, macOS 13.3 or later.
  Passwords are locked with a key in the macOS keychain.

## 0.2.0

- **The app is now built on Tauri and Rust** instead of Electron. The screens are
  the same. Printing now always opens the document as a PDF in your PDF viewer.
- **Your data from 0.1.0 comes along.** On its first start the new app copies it from
  `%APPDATA%\erp-desktop` into its own folder, `%APPDATA%\com.codeworks.erp.desktop`: all
  companies, attachments, exports, backups, the saved mail password and the sign-ins.
  Usernames and passwords stay the same.
  - Close 0.1.0 first, and use the same Windows account.
  - The old folder is not changed. Keep it until you have checked your data.
  - The copy happens once, and only while the new app has no data of its own.
  - If the saved mail password or the key for off-site copies cannot be read, the app asks
    for it again.
- **Microsoft Edge WebView2 is needed.** Windows 11 includes it. If it is missing, the
  installer downloads it.
- **The optional encrypted database mode is gone.** An encrypted 0.1.0 database is not
  moved: the app says so and does not start, and the old folder stays as it was. To protect
  the data on your PC, turn on Windows device encryption or BitLocker. Off-site backup
  copies are still encrypted.
- **Forgot your password?** now works without help and without internet. The app gives
  each administrator a recovery code: during setup, or later in Settings > Users. Enter
  it on the sign-in page to set a new password.
- **Stock In and Stock Out now reach the books.** Stock In is booked against owner's
  capital, Stock Out as a stock difference, so Inventory on the balance sheet matches the
  shelves. Earlier entries are not changed. If you used Stock In or Stock Out in 0.1.0,
  correct the Inventory account once with a journal entry.
- A customer or supplier with an open balance, and an item still in stock, can no longer be
  deleted.
- Two items can no longer share a barcode.
- Names made only of spaces and broken email addresses are refused.
- **Prices that include tax** are now right everywhere. A bill made from the goods receipt
  of such a purchase order added the tax twice, and stock was valued with the tax in it.
  Delete and recreate draft bills that show the wrong total.
- **Payroll for people who leave on the 1st:** the month before is now a normal month. In 0.1.0
  it already settled their yearly tax. Check payrolls of people whose last day was the 1st.
- **Paying a bill with goods and services** now books the full payment. In 0.1.0 the service
  part stayed in Accounts Payable. Check that account, and correct what is left over from
  such paid bills once with a journal entry.
- **Safer restore.** A restore that is cut off or fails now always ends with your complete
  old data or the complete backup. A failed restore no longer tries again by itself later.
  - If the data file goes missing, the app offers to bring back the newest working backup.
  - Backups made with this version bring the sign-ins along to another PC. They hold the
    secret behind your passwords, so keep the backups folder private. After restoring an
    older backup on another PC, the administrator who restored it signs in and gives the
    others new passwords.
  - A company whose file is damaged no longer stops the backup of the others. The app says
    which company is missing.
- **Uninstalling keeps your data.** The option to delete it is gone, and setup goes straight
  over an older version. An older version refuses data that a newer one has used.
- **Services on an order** now go on the bill or invoice made from its goods receipt or
  delivery note, once. Orders show what is still to be received, delivered, billed or
  invoiced. Older orders whose services were billed separately can show "Services not
  billed".
- **Dates count as whole days.** An entry dated today counts in today's balances at once, and
  a document due today is not overdue yet.
- In currencies without decimals, `15.000` means fifteen thousand in every language.
- **Faster with many invoices.** Lists, reports and saving no longer slow down as the company
  grows, backups run without holding up your work, and the journal opens with the newest
  1,000 entries.
- The app asks before you leave a form or window with unsaved changes, also when you switch
  company, sign out or close the app.
- Materials issued to a project come from your default warehouse, not always the main one.
- Importing a CSV file saved by Excel keeps accented letters and the euro sign.
- An email that times out says whether it is safe to send it again.
- **Saved files are easy to find.** PDFs, e-invoice and tax files and the support file now go
  to your Downloads folder, and never replace a file that is already there.
- On a small or enlarged screen the window fills the screen, so no button is hidden behind
  the taskbar.

## 0.1.0

The first release of CodeWorks ERP: a free, open-source ERP for Windows. Your data
stays on your PC.

### Included

- **Sales, purchasing and stock:** quotations, orders, invoices, bills, returns, price
  lists, commissions, purchase requests, delivery notes and goods receipts. Batches,
  serial numbers, expiry dates, landed costs and reorder suggestions.
- **Accounting:** ledger, bank reconciliation, budgets, fixed assets and reports.
- **Manufacturing:** bills of materials, work orders and a production plan.
- **E-invoicing:** files for Peppol BIS Billing 3.0, PINT SG and PINT A-NZ, and e-Faktur
  for Indonesia.
- **Email:** send documents through your own mail server.
- **CRM:** leads, deals, activities and reminders.
- **People:** payroll, attendance, leave, expense claims and cash advances.
- **Projects, construction, services and cashier.** The cashier screen shows whether the
  barcode scanner is connected and lets you test it.
- **Several companies in one install,** each with its own country, currency, taxes and
  numbering. A person can have a different role in each.
- **Backups:** every night and on demand, with an optional encrypted copy in a folder
  you choose.
- **A short first-time setup:** language, your account, your business, and the modules
  you need. Turn modules on or off later in Settings > Modules.
- **Languages:** Indonesian, English, Spanish, Portuguese, French, German, Simplified
  Chinese, Japanese and Hindi. Tax presets for sixteen countries.

### Good to know

- Document numbers start as `INV-001/2026`, `PO-001/2026` and so on. Change the format in
  Settings > Numbering.
- One PC holds the data. There is no shared server and no phone access.
- The app writes e-invoice files. It does not deliver them to the Peppol network.
- There are no combined reports across companies yet.

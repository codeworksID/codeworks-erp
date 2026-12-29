# CodeWorks ERP onboarding guide

**English** · [Bahasa Indonesia](id.md) · [Español](es.md) · [Português (Brasil)](pt.md) · [Français](fr.md) · [Deutsch](de.md) · [简体中文](zh.md) · [日本語](ja.md) · [हिन्दी](hi.md)

This guide gets a new user from installation to a first sale, then explains every feature, page by page. You don’t need to know accounting. Read up to **Your first day** in order, then use the rest as a reference.

The examples use Kopi Senja, a coffee distributor in Indonesia. It buys 20 bags of coffee beans and sells 5. You can follow along with these numbers or use your own.

**You need:** a Windows PC and the installer file. The app keeps all its data on that PC and works without internet.

> [!WARNING]
> If you follow the example, use a practice company, not your real one. Once you post an invoice it stays on record, and the country and currency can no longer be changed.

## Install the app and set up your company

Run the installer and follow its steps. Then open CodeWorks ERP from the Start menu. The first time it opens, it asks you four things:

1. **Language.** Pick one of the nine languages and click **Continue**. This guide uses English.
2. **Your account.** Choose a username and a password of at least 8 characters, then click **Create account**. This is the administrator account.
3. **Your business.** Type `Kopi Senja` as the business name. Set the country to Indonesia and the currency to IDR, then click **Continue**.
4. **Your modules.** Click **Trading or distribution**. The app ticks the modules that suit that kind of business. Click **Start using CodeWorks ERP**.

A window titled **Your books are ready** appears. Click **Skip for now** to follow this guide, or take the one-minute tour first.

> [!WARNING]
> Next, the app shows your **recovery code**, once. Write it down and keep it away from this computer: it is how you set a new password if you forget yours. There is no reset email, because your account exists only on your PC.

## Find your way around

You start on the **Dashboard**, which shows sales, profit, and what customers owe you. The menu on the left is grouped by the work you do:

| Menu group | Pages | Use it to |
| --- | --- | --- |
| Sales & customers | Retail Cashier (POS), Sales, Customers, CRM | Sell, invoice and see who owes you |
| Purchasing & stock | Purchasing, Suppliers, Inventory | Record what you buy and check stock |
| Operations | Manufacturing, Projects, Construction | Make goods and run customer jobs |
| Finance | Accounting, Bank reconciliation, Fixed assets, Reports | See profit, cash and tax |
| People | Attendance, Leave, Expenses, Payroll | Track time and pay staff |
| System | Settings, Company Profile, Backup, Audit Log, Trash | Look after the app and your data |

You see only the modules you picked during setup. An administrator can turn the others on in **Settings > Modules**; turning one off deletes nothing.

Two keys save a lot of clicking:

- **Ctrl+K** searches everything. Type `new invoice` or a customer’s name and press Enter.
- **F1** opens help for the page you are on.

The **Getting started** list on the Dashboard ticks off each setup step as you finish it. Click Customize on the Dashboard to add, move or remove its panels.

## How the parts connect

You enter each thing once. When you post a bill or an invoice, stock, bookkeeping and reports all update from it.

```mermaid
flowchart TD
  suppliers["Suppliers"] --> purchasing["<b>Purchasing</b><br>orders, bills, returns"]
  manufacturing["Manufacturing"] --> inventory["<b>Inventory</b><br>stock in each warehouse"]
  crm["CRM, projects, cashier"] --> sales["<b>Sales</b><br>orders, invoices, returns"]
  purchasing -- "goods in" --> inventory
  inventory -- "goods out" --> sales
  purchasing -- "what you owe" --> accounting["<b>Accounting</b><br>written for you each time a document is posted"]
  inventory -- "stock value and cost" --> accounting
  sales -- "what you earn" --> accounting
  people["<b>Payroll and expenses</b><br>salaries, claims"] --> accounting
  accounting --> reports["<b>Dashboard and Reports</b><br>profit, cash, who owes you, tax"]
```

## Your first day

Buy 20 bags of coffee, sell 5, and see a gross profit of Rp 250,000. Fields not mentioned here can stay as they are.

### Add an item, a customer and a supplier

1. Open **Inventory** and click **New Item**. Enter the name `Arabica Beans 1 kg`, the unit `bag`, minimum stock `5`, purchase cost `100000` and selling price `150000`. Click **Save**.
2. Open **Customers** and click **New Customer**. Enter the name `Warung Melati` and payment terms of `30` days. Click **Save**.
3. Open **Suppliers** and click **New Supplier**. Enter the name `Gayo Roasters` and payment terms of `14` days. Click **Save**.

### Buy stock

1. Open **Purchasing**, choose the **Bills** tab and click **New Bill**.
2. Pick the supplier Gayo Roasters and the item Arabica Beans, and enter a quantity of `20`. The cost and 11% tax fill in by themselves.
3. Check that the total is Rp 2,220,000, then click **Save**. The bill is now a draft.
4. Click **Post**, then **Post** again to confirm. The 20 bags are now in stock.

> [!NOTE]
> A draft changes nothing. Posting updates your stock and your books. After that you can’t edit the document; you can only void or correct it.

### Sell and get paid

1. Open **Sales**, choose the **Invoices** tab and click **New invoice**.
2. Pick the customer Warung Melati and the item Arabica Beans, and enter a quantity of `5`.
3. Check that the total is Rp 832,500, then click **Save**.
4. Click **Post** and confirm. Use **Print / PDF** to give the customer a copy.
5. When the money arrives, click **Receive payment**, choose Bank or Cash, and click **Save payment**. The invoice now says **Paid**.

To pay the supplier, open the bill, click **Pay Bill** and then **Save payment**.

### Check the result

Open **Reports**. Profit & Loss shows:

|  | Amount | Where it comes from |
| --- | --: | --- |
| Net revenue | Rp 750,000 | 5 bags at Rp 150,000, without tax |
| Cost of goods sold | Rp 500,000 | 5 bags at Rp 100,000 |
| Gross profit | Rp 250,000 | Revenue minus cost |

**Inventory** shows the 15 bags that are left, worth Rp 1,500,000. The tax you collected is not income, so it is not part of the profit.

## Sales and customers

### Sales

Every sales document lives here, one tab per type. Only posting an invoice or shipping a delivery note takes goods out of stock.

| Tab | What it is for |
| --- | --- |
| Quotations | A price offer. When the customer accepts, turn it into an order or invoice without retyping |
| Orders | What a customer has agreed to buy. Confirm it, then deliver and invoice it |
| Delivery Notes | Goods leaving your warehouse. One order can ship in several deliveries |
| Invoices | What the customer must pay. Record payments here, in full or in part |
| Credit Notes | Returns and price corrections on a posted invoice |
| Recurring Invoices | Drafts created for you every week or month, for retainers or subscriptions |
| Price Lists | Special prices for customer groups such as wholesale, with cheaper prices for larger quantities |
| Commission | What each salesperson earns, based on sales before tax and less returns |
| AR Aging | Who owes you money, grouped by how late it is |

Made a mistake on a posted invoice? Use **Void** to cancel all of it, or **Credit note** to correct part of it.

### Customers

The customer list shows contact details, payment terms, the unpaid balance and the overdue part. Click a customer to see all their documents, take one payment for several invoices with **Receive Payment**, or print a statement from **Receivables Ledger**.

To bring in an existing list, click **Template**, fill in the Excel file, then click **Import**. You see a preview before anything is saved.

### CRM

The CRM follows a possible sale from first contact to quotation.

1. Add the person or company under **Leads**.
2. Click **New deal** on the lead and enter the expected value.
3. On the **Pipeline** tab, use **Move to** as the deal moves forward.
4. Choose **Win**. The app creates the customer and a draft quotation.

Use **Activities** for calls, meetings and tasks; they remind you in the bell at the top. Staff see only their own leads and deals, and administrators see everyone’s.

### Retail Cashier (POS)

The cashier is a fast till for shops. Every sale is a paid invoice, so stock and books update by themselves.

1. Click **Open shift** and enter the cash already in the drawer.
2. Scan a barcode, or type part of the item’s name.
3. Press **F9** to take payment by cash, card, transfer or QRIS.
4. At the end of the day, click **Close shift** and enter the cash you counted. Any difference is recorded.

## Purchasing and stock

### Purchasing

This page covers buying, from a staff request to the supplier’s bill. Small businesses often need only **Bills**.

| Tab | What it is for |
| --- | --- |
| Requests | Staff ask for something to be bought and an administrator approves it |
| Purchase Orders | Your order to a supplier. It changes neither stock nor what you owe |
| Goods Receipts | Goods that arrive before their bill. Stock goes up now and you bill the receipt later |
| Bills | What you must pay a supplier. Posting a bill for goods you have not received yet also adds them to stock |
| Landed costs | Freight, duty and other charges, spread over the goods they belong to |
| Debit Notes (Returns) | Goods sent back to a supplier. They lower what you owe |
| AP Aging | What you owe, grouped by how late it is |

### Suppliers

This list works like Customers, for the businesses you buy from. Set the payment terms carefully, because they decide each bill’s due date. Open a supplier and click **Pay Bills** to pay several bills at once.

### Inventory

Inventory shows what you stock, how much there is and what it is worth. The app values stock at its average purchase cost.

| Tab | What it is for |
| --- | --- |
| Items | Your products and services, with prices and minimum stock |
| Lots | Batches and serial numbers, with expiry dates and a history of where each one went |
| Reorder | Suggests what to buy when stock runs low, and creates draft purchase orders |
| Stock Count & Adjustments | Compare the shelf with the app and correct the difference |
| Warehouse Transfers | Move goods between your warehouses |
| Warehouses | The places where you keep stock |

To track an item by batch or serial number, set **Tracking** when you create it. Sales then pick the batch that expires first.

### Manufacturing

Use this if you make goods from other goods.

1. Under **Bills of materials**, list the components of a finished item, plus labour and overhead.
2. Under **Work orders**, choose what to make and how many.
3. Complete the work order. Components leave stock and finished goods come in at their real cost.

**Production plan** compares orders with stock and creates draft work orders for what is missing.

## Finance

### Accounting

Invoices, bills and payments write their own bookkeeping entries, so most days you don’t need to touch this page.

| Tab | What it is for |
| --- | --- |
| Chart of Accounts | The list of accounts, such as cash, sales and rent, with their balances |
| Journal | Every bookkeeping entry. Add one by hand only for opening balances and corrections |
| Trial Balance & Ledger | All balances on a date, or every transaction in one account |
| Cash & bank | Your cash boxes and bank accounts |
| Budget | A yearly plan per account, compared with the real figures each month |

**Close period** locks everything up to a date, so nobody can change a finished month by accident. An administrator can reopen it.

### Bank reconciliation

This page checks your bank statement against your books. Download the statement as CSV from internet banking, click **Import statement**, then click **Auto-match**. Match the remaining rows by hand. For a bank fee that isn’t in your books yet, use **Book from statement**.

### Fixed assets

Register equipment, vehicles and buildings that you keep for years. Each month, click **Run depreciation** to record how much of their cost was used up. Running it twice does no harm, because recorded months are skipped.

### Reports

Every report can be printed, saved as PDF or exported as CSV.

| Your question | Report |
| --- | --- |
| Did I make money? | Profit & Loss |
| What do I own and owe? | Balance Sheet |
| Where did the cash go? | Cash Flow |
| What happened in one account? | General Ledger |
| Who buys the most, and what sells best? | Sales by Customer, Sales by Item, Sales by Period |
| Where do I spend the most? | Purchases by Supplier |
| Who is late paying, and whom do I owe? | Receivables Aging, Payables Aging |
| What is my stock worth? | Stock Summary |
| How much VAT do I report? | VAT (PPN), with an e-Faktur export for Indonesia |

## Projects and construction

Both pages show the profit of each customer job. Every billing creates a draft invoice, which you check and post under Sales.

|  | Projects | Construction |
| --- | --- | --- |
| Made for | IT, consulting and agencies | Building work |
| Ways to bill | Fixed price, hours worked or a monthly retainer | Down payment, then progress bills as a share of the contract |
| Tracks | Team rates, timesheets, tasks and milestones | Budget against actual cost, change orders and materials taken to site |
| Special feature | Hours can be marked as not billable | Holds back retention until handover |

Link supplier bills to the project so that they count as costs.

## People

Add your employees under **Payroll > Employees** first. To let someone clock in, ask for leave or claim expenses, link their user account to their employee record under **Attendance > People**.

### Attendance

Staff click **Clock in** and **Clock out**, or an administrator imports the CSV file of a fingerprint or face machine. **Monthly report** adds up the days and hours of each employee.

### Leave

Staff click **Request leave** and pick the type and dates. Administrators approve requests, set the leave types and choose how many days each person has. Approved unpaid leave can come off the salary; that switch is off until you turn it on in the **Payroll** tab of the Leave page.

### Expenses

Staff claim back what they paid for the company, with photos of the receipts. An administrator approves the claim, then pays it under **To pay**. Before the first claim, add at least one kind of expense under **Categories**.

### Payroll

The tax and social security rules in Payroll are Indonesian: PPh 21, BPJS and the THR holiday bonus.

1. Choose the month and click **Prepare payroll**. Every active employee gets a line.
2. Edit lines for overtime, bonuses or unpaid days.
3. Choose the bank account and click **Pay and book**.
4. Print the payslips and download the bank transfer file.

## Running the app

Only administrators see these pages. Before your first real invoice, fill in the company profile, check the document numbers and set up a backup copy.

### Company Profile and Settings

**Company Profile** holds the name, address, tax ID and logo that appear on your documents. Everything else is a tab in **Settings**:

| Tab | What it is for |
| --- | --- |
| Localization | The app’s language |
| Document Design | The look of invoices and orders: logo, colors, bank account, signature and terms |
| Document Numbering | How invoice and order numbers are built, such as INV-001/2026 |
| FX Rates | Exchange rates, if you buy or sell in a foreign currency |
| Region and tax | Country, currency and tax rates. The region is fixed after your first document |
| E-invoicing | Your details for Peppol e-invoice files. The app makes the file but does not send it |
| Email | Your own mail server, so you can email documents from the app |
| Modules | Turn parts of the app on or off |
| Companies | Run several companies in one app, each with its own books |

### Users

Open **Settings** and click **Users**, then **New User**. Give each person their own account, so that you can see who did what.

| Role | Can do |
| --- | --- |
| User | Daily work, such as selling, buying and stock |
| Administrator | Everything, including users, settings, backups and approvals |

When someone leaves, deactivate the account. Their history stays.

### Backup

The app backs itself up every night and keeps the 7 newest copies. Click **Backup Now** before a big change, such as an import.

Those copies are on the same PC, so they don’t help if it breaks or is stolen. Under **Automatic copy to Google Drive / OneDrive**, click **Set up** to keep an encrypted copy elsewhere.

> [!WARNING]
> Write down the recovery password for the encrypted copy. You need it to restore on a new PC. Restoring replaces everything entered since that backup.

### Audit Log and Trash

**Audit Log** shows who created, changed or deleted something, and when. Nobody can edit it. **Trash** lets an administrator bring back deleted items, customers, suppliers and drafts.

## Common problems

Press **F1** first: it explains the page you are on and can show you around it.

| Problem | What to do |
| --- | --- |
| Windows warns you about the installer | The installer is not signed yet. Continue only if you got the file from CodeWorks |
| A page in this guide is not in your menu | Ask an administrator to turn it on in **Settings > Modules**. Payroll and the System pages are for administrators only |
| Stock did not change after a purchase or sale | The document is still a draft. Open it and click **Post** |
| You can’t edit an invoice or bill | It is already posted. Void it, or use a credit note or return |
| You can’t void an invoice | Void its payments and credit notes first |
| You can’t save or post with an older date | That month is closed. An administrator can reopen it in **Accounting** |
| A user forgot their password | An administrator resets it on the **Users** page |
| The only administrator forgot their password | Click **Forgot your password?** on the sign-in page and enter your recovery code. Without a code, only another administrator can reset the password. Check on the **Users** page that you have a code |

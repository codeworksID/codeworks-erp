# E-invoicing and email

The app writes e-invoice files that other bookkeeping systems and Peppol access points
can read, and it emails documents as PDF. Both work without a subscription. Making a
file needs no internet connection.

## What it does not do

- It does not send files into the Peppol network. Upload the file to your access point,
  or email it to a customer who accepts that.
- It does not make files for other national systems such as MyInvois in Malaysia. The
  Coretax e-Faktur export for Indonesia is separate and unchanged.
- It does not email payslips.

## Setting up your company

An administrator opens Settings, E-invoicing:

1. Choose the usual format.
2. Enter your e-invoice address. This is your Peppol ID in two parts: the type, for
   example 9930 for a German VAT number, and the number itself.
3. Enter your VAT or GST number, your registration number and your address.
4. Enter a bank account if customers should see where to pay.

The seller name and email address come from the company profile, and the country from
Region and tax.

## Tax categories

An e-invoice states a category for every tax code. Automatic uses Standard rate for a
rate above 0 % and Zero rated for 0 %.

Choose another category for exempt goods, exports, reverse charge, sales to other EU
countries, or sales outside VAT. These need an exemption code or a reason in words. Ask
your accountant which one applies.

## Customer details

Open the customer, choose Edit and open E-invoicing. Enter the country, the e-invoice
address and, for business customers, the VAT number. The buyer reference is used when an
invoice has none of its own. Many customers want their purchase order number there.

## Checking and saving a file

1. Open a posted invoice or credit note and choose E-invoice.
2. Choose Check. The list shows what is missing or wrong. Red points stop the export,
   and amber ones do not.
3. Choose Save file. The file is written to the exports folder of the app, and its path
   is shown.

The app checks the rules its files can break. It is not the official Peppol validator.
Before sending your first real file, test one with your access point or on the
[Peppol validator](https://peppol.helger.com/public/locale-en_US/menuitem-validation-upload).
That uploads the file to another company, so use an invoice with made-up data.

## National rules in Europe

Peppol adds rules for sellers in some countries. The app checks the ones its files can
break and says what is missing.

| Seller in | Also needed |
| --- | --- |
| Germany, for a German customer | your phone number and email address in the company profile, your bank account, your city and postal code, and those of the customer |
| Netherlands | your full address and bank account; KvK or OIN as registration number; credit notes linked to their invoice; for a Dutch customer also their full address |
| Denmark | CVR as registration number (type 0184); for a Danish customer the bank account as IBAN |
| Norway | the VAT number written as NO, nine digits and MVA |
| Sweden | the VAT number as SE and twelve digits; for a Swedish customer the rates 6, 12 or 25 % |
| Italy | your full address |
| Iceland | kennitala as registration number (type 0196) and the address; the same for an Icelandic customer |

Greek companies are not supported. Their files need a number from the tax authority.

## Which format to choose

| Format | For customers in |
| --- | --- |
| Peppol BIS Billing 3.0 | Europe and the United Kingdom |
| PINT SG | Singapore |
| PINT A-NZ | Australia and New Zealand |

There is no general PINT choice, because the network only accepts a country version.

## Singapore

- Your street, postal code and registration number are required, and so are the street
  and postal code of the customer.
- A credit note needs a reason.
- Without a GST number of your own, the file marks every line as sold by a company that
  is not registered for GST.
- Exempt sales are written as ES33. For ESN33, choose the category Exempt and the
  exemption code ESN33.
- An invoice in another currency also states its totals and the GST in Singapore
  dollars. For that, the base currency must be SGD.
- Enter the registration number (UEN) of the customer. The validator warns when it is
  missing.

## Australia and New Zealand

Seller and customer both need a registration number: the ABN (type 0151) in Australia
and the NZBN (type 0088) in New Zealand.

## Numbers that are checked

The check digit is verified for GLN and NZBN, ABN, and the company numbers of Norway,
Belgium and Sweden. For Denmark only the length is checked. Other numbers are accepted
as typed.

## Setting up email

An administrator opens Settings, Email and enters the details the email provider lists
as SMTP: server, port, encryption, user name and password. Many providers want an app
password instead of the normal one.

- The password is locked to this PC and never shown again. After moving to another PC,
  or after changing the server or user name, enter it again.
- Save, then send a test message to yourself.
- The first checkbox switches sending on or off for everyone.

## Sending a document

- Invoices, credit notes, quotations, orders, purchase orders and debit notes: choose
  Print / PDF, then Email.
- Delivery notes: choose Email on the open delivery note.
- Customer statements: choose Email on the statement.

Draft and voided invoices, credit notes and debit notes cannot be sent. Neither can
cancelled orders or voided delivery notes. For a posted invoice or credit note, the
e-invoice file can be attached as well. At most 10 addresses can receive one email.

## Email history

A document that was emailed shows its Email history: date, recipients, subject, sender,
and whether the mail server accepted it. "Sent" means accepted by the server, not read
by the customer. Attachments themselves are not kept.

If the server does not answer within 30 seconds, the attempt is recorded as failed, but
the message may still arrive. Ask the recipient before sending it again.

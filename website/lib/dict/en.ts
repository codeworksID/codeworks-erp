import type { Dict } from '../i18n'

export const en: Dict = {
  meta: {
    title: 'CodeWorks ERP: Accessible ERP for everyone',
    description:
      'Sales, purchasing, inventory, accounting and reports in one Windows app. Runs offline, fits any country, and speaks nine languages. Free and open source under the MIT licence.',
  },
  nav: {
    features: 'Features',
    download: 'Download',
    faq: 'FAQ',
    source: 'Source code',
    menu: 'Menu',
    main: 'Main',
    skip: 'Skip to content',
  },
  home: {
    title: 'Accessible ERP for everyone.',
    subtitle:
      'Run your sales, stock, purchasing and books in one free Windows app. No accounting background, subscription or internet connection needed.',
    ctaDownload: 'Download free',
    ctaFeatures: 'See what it does',
    ctaFaq: 'Read the common questions',
    ctaSource: 'View the source',
    note: 'Free · Windows 10/11 · Nine languages',
    noteSoon: 'Free · Windows 10/11 · Nine languages · Download coming soon',
    salesAlt:
      'The sales screen in CodeWorks ERP, with a list of invoices, their customers, amounts and status.',
    reportsAlt: 'The profit and loss report in CodeWorks ERP.',
    dashboardAlt:
      'The CodeWorks ERP dashboard: revenue, profit, receivables, payables and cash totals, a revenue and expense chart, overdue invoices and recent transactions.',
    sampleNote: 'The screenshots show a sample company.',
    featuresTitle: 'From quotation to balance sheet, in one app.',
    sales: {
      title: 'Sell, buy and manage stock',
      body: 'Quotes, orders, invoices and payments. Stock moves automatically with every invoice and bill.',
    },
    reports: {
      title: 'Reports from the same entries',
      body: 'Profit and loss, balance sheet, cash flow and overdue invoices come straight from your books. Print them, or save them as PDF or CSV.',
    },
    efaktur: {
      title: 'e-Faktur for Indonesia',
      body: 'Export your sales tax invoices as a file for the Coretax tax system, without typing them again.',
    },
    global: {
      title: 'Set up for your country',
      body: 'Choose your country on first run and its tax codes, currency and document labels are filled in. There are presets for 16 countries, Indonesia included.',
    },
    offline: {
      title: 'Your books stay on your computer.',
      body: 'There is no server and no subscription. You can invoice, count stock and close the month with the internet off.',
      onlineTitle: 'The app only goes online to',
      online: [
        'fetch exchange rates, when you ask for them',
        'send email from your own mail account',
      ],
    },
    backup: {
      title: 'Automatic backups',
      body: 'Every night, with optional encrypted copies to Google Drive or OneDrive.',
    },
    team: {
      title: 'A sign-in for each person',
      body: 'Staff and administrators get different access. See who changed what, and bring back deleted records.',
    },
    typesTitle: 'What kind of business do you run?',
    typesBody:
      'The app asks this on first run and turns on the parts that fit. Every part is included, and you can change your choice at any time.',
    types: [
      {
        name: 'Shop',
        body: 'Scan barcodes, take cash or card, print receipts and count the drawer at closing time.',
      },
      {
        name: 'Trading or distribution',
        body: 'Send quotations, deliver one order in parts, set prices per customer group and see who owes you.',
      },
      {
        name: 'Services or agency',
        body: 'Log hours, then bill them by the hour, by milestone or as a monthly fee.',
      },
      {
        name: 'Construction',
        body: 'Set a budget, bill the down payment and each stage, and track retention until handover.',
      },
      {
        name: 'Manufacturing',
        body: 'Keep a parts list for everything you make, run work orders and see what each unit cost.',
      },
    ],
    typesPayroll:
      'Staff in Indonesia? Payroll works out BPJS, PPh 21 income tax, overtime and the THR holiday bonus.',
    openTitle: 'Free, for business too.',
    openBody:
      'CodeWorks ERP is open source under the MIT licence. You may use, copy and change it.',
    openBodySoon:
      'CodeWorks ERP is released under the MIT licence: you may use, copy and change it. The source code will be published together with the first public version.',
    openSource: 'Source code on GitHub',
    openLicense: 'Read the MIT licence',
    openIssues: 'Report a problem',
  },
  download: {
    title: 'Download CodeWorks ERP',
    subtitle: 'Free and open source. Every feature is included.',
    button: 'Download for Windows',
    soonTitle: 'Coming soon.',
    soonBody: 'The first public version is not out yet. The download will be on this page.',
    requirements:
      'Windows 10 or 11 (64-bit) with Microsoft Edge WebView2. The installer adds WebView2 if it is missing. No internet needed once installed.',
    source: 'Want to build it yourself? The source code is on GitHub.',
    stepsTitle: 'Getting started',
    steps: [
      'Run the installer.',
      'Pick your language and create the administrator account.',
      'Enter your business name and country, and choose what kind of business it is.',
      'Add your customers, suppliers and items, or import them from Excel.',
    ],
    warning:
      'Windows may show a warning, because the installer is not signed yet. Click More info, then Run anyway.',
    setupAlt:
      'The first-run setup in CodeWorks ERP, with the business name, country and currency on one side and a sample invoice on the other.',
    setupNote: 'The first-run setup. The sample invoice fills in as you type.',
  },
  faq: {
    title: 'Frequently asked questions',
    items: [
      {
        q: 'Is it really free?',
        a: 'Yes. CodeWorks ERP is open source software under the MIT licence. Every feature and module is included. No account and no subscription.',
      },
      {
        q: 'Where is the source code?',
        a: 'On GitHub, in the CodeWorks ERP project of codeworksID. You may read it, build it and change it.',
      },
      {
        q: 'Does it really work without internet?',
        a: 'Yes. The app and its data are on your PC. It goes online to fetch exchange rates when you ask for them, and to send email if you set that up. Uploading e-Faktur to Coretax and syncing backup copies with Google Drive or OneDrive need internet too.',
      },
      {
        q: 'Does it work outside Indonesia?',
        a: "Yes. Pick your country on first run and the app installs that country's tax codes, currency and document labels. Sixteen country presets are included, every active ISO currency is available, and the interface speaks nine languages.",
      },
      {
        q: 'Where is my data stored?',
        a: 'On your PC. We do not receive your business data.',
      },
      {
        q: 'What if my computer breaks?',
        a: 'Your data is safe if you have a backup. The app makes one every night and can copy it to Google Drive or OneDrive. Install the app on the new PC and restore the backup.',
      },
    ],
    report: {
      q: 'How do I report a problem or ask for a feature?',
      issue: 'Open an issue on the project’s GitHub page.',
      email: 'Write to {email}.',
    },
  },
  footer: {
    tagline: 'Offline ERP software for small business, anywhere. Free and open source.',
    support: 'Support',
    license: 'Released under the MIT licence.',
  },
  legal: {
    privacy: 'Privacy Policy',
  },
}

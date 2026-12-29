// Shown while the data of version 0.1.0 is copied, before the app itself can
// load, so its few texts live here. The language comes after the # in the address.
const TEXTS = {
  id: [
    'Memindahkan data Anda ke versi baru',
    'Ini hanya sekali dan bisa memakan beberapa menit. Mohon jangan matikan PC.',
  ],
  es: [
    'Trasladando tus datos a la nueva versión',
    'Solo ocurre una vez y puede tardar unos minutos. No apagues el equipo.',
  ],
  pt: [
    'Movendo seus dados para a nova versão',
    'Isso acontece só uma vez e pode levar alguns minutos. Não desligue o PC.',
  ],
  fr: [
    'Transfert de vos données vers la nouvelle version',
    'Cela n’arrive qu’une fois et peut prendre quelques minutes. Laissez le PC allumé.',
  ],
  de: [
    'Ihre Daten werden in die neue Version übernommen',
    'Das geschieht nur einmal und kann einige Minuten dauern. Bitte lassen Sie den PC eingeschaltet.',
  ],
  zh: ['正在将您的数据迁移到新版本', '只需进行一次，可能需要几分钟。请不要关闭电脑。'],
  ja: [
    'データを新しいバージョンに移しています',
    'この作業は一度だけで、数分かかることがあります。PCの電源を切らないでください。',
  ],
  hi: [
    'आपका डेटा नए संस्करण में ले जाया जा रहा है',
    'यह सिर्फ़ एक बार होता है और कुछ मिनट लग सकते हैं। कृपया PC चालू रखें।',
  ],
}
const locale = location.hash.slice(1)
const text = TEXTS[locale]
if (text) {
  document.documentElement.lang = locale
  document.getElementById('title').textContent = text[0]
  document.getElementById('body').textContent = text[1]
}

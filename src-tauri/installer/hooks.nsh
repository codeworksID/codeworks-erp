; What this file changes in Tauri's installer:
;   - no way to delete the data while uninstalling
;   - an upgrade or reinstall goes over the old files, without uninstalling
;   - an older version is refused
;   - an open app is asked to close, never ended by force
;   - 0.1.0 is removed first
;
; Upgrade from CodeWorks ERP 0.1.0, which was built with Electron.
;
; That installer (electron-builder) uses the same Program Files folder but its
; own registry keys, so Tauri's installer does not notice it. This hook runs
; its uninstaller first. The user's data in %APPDATA%\erp-desktop is never
; touched: the new app copies it from there on its first start.
;
; Facts taken from node_modules/app-builder-lib (26.x):
;   - the key is UUID v5 of the appId (NsisTarget.js, multiUser.nsh)
;   - "--updated" makes its uninstaller move the files aside first and put them
;     back when one is locked (uninstaller.nsh), and never delete app data
;   - "_?=" makes it run in place, so ExecWait really waits. It must come last
;     and must not be quoted. Run from a copy, because it deletes its folder.

!define ERP_OLD_GUID "e2e77542-9c60-5a3d-adc8-e652a4bf6a0b"
!define ERP_OLD_INSTKEY "Software\${ERP_OLD_GUID}"
!define ERP_OLD_UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${ERP_OLD_GUID}"
!define ERP_OLD_UNINSTALLER "Uninstall CodeWorks ERP.exe"

; Only administrators can write here.
!define ERP_OLD_COPYDIR "$PROGRAMFILES64\CodeWorks ERP setup"

Var ErpExe
Var ErpOpen
Var ErpTries
Var ErpWindow
Var ErpNewer
Var ErpOldKey
Var ErpOldDir
Var ErpOldFlags
Var ErpOldResult
Var ErpOldTries

; The languages are loaded after this file, so they are named by number here,
; in the order of tauri.conf.json: en id es pt-BR fr de zh ja hi. PRODUCTNAME
; is not defined yet either, so the name is written out.
LangString erpOldRemoving 1033 "Removing the previous version. Your data is kept."
LangString erpOldFailed 1033 "The previous version of CodeWorks ERP could not be removed (code $ErpOldResult), so the new one was not installed. Your data is safe.$\r$\n$\r$\nClose CodeWorks ERP for every user of this PC, then try again. If it still fails, restart Windows and run this installer again."
LangString erpOldRemoving 1057 "Menghapus versi sebelumnya. Data Anda tetap disimpan."
LangString erpOldFailed 1057 "Versi CodeWorks ERP sebelumnya tidak dapat dihapus (kode $ErpOldResult), jadi versi baru belum dipasang. Data Anda aman.$\r$\n$\r$\nTutup CodeWorks ERP di semua akun komputer ini, lalu coba lagi. Jika masih gagal, mulai ulang Windows dan jalankan pemasang ini lagi."
LangString erpOldRemoving 3082 "Quitando la versión anterior. Sus datos se conservan."
LangString erpOldFailed 3082 "No se pudo quitar la versión anterior de CodeWorks ERP (código $ErpOldResult), así que la nueva no se instaló. Sus datos están a salvo.$\r$\n$\r$\nCierre CodeWorks ERP en todas las cuentas de este PC y vuelva a intentarlo. Si sigue fallando, reinicie Windows y ejecute de nuevo este instalador."
LangString erpOldRemoving 1046 "Removendo a versão anterior. Seus dados são mantidos."
LangString erpOldFailed 1046 "Não foi possível remover a versão anterior do CodeWorks ERP (código $ErpOldResult), por isso a nova não foi instalada. Seus dados estão seguros.$\r$\n$\r$\nFeche o CodeWorks ERP em todas as contas deste PC e tente de novo. Se ainda falhar, reinicie o Windows e execute este instalador novamente."
LangString erpOldRemoving 1036 "Suppression de la version précédente. Vos données sont conservées."
LangString erpOldFailed 1036 "La version précédente de CodeWorks ERP n'a pas pu être supprimée (code $ErpOldResult), la nouvelle n'a donc pas été installée. Vos données sont intactes.$\r$\n$\r$\nFermez CodeWorks ERP dans toutes les sessions de ce PC, puis réessayez. Si le problème persiste, redémarrez Windows et relancez ce programme d'installation."
LangString erpOldRemoving 1031 "Die vorherige Version wird entfernt. Ihre Daten bleiben erhalten."
LangString erpOldFailed 1031 "Die vorherige Version von CodeWorks ERP konnte nicht entfernt werden (Code $ErpOldResult), daher wurde die neue nicht installiert. Ihre Daten sind sicher.$\r$\n$\r$\nSchließen Sie CodeWorks ERP bei allen Benutzern dieses PCs und versuchen Sie es erneut. Falls es weiterhin fehlschlägt, starten Sie Windows neu und führen Sie dieses Installationsprogramm noch einmal aus."
LangString erpOldRemoving 2052 "正在移除旧版本。您的数据会保留。"
LangString erpOldFailed 2052 "无法移除旧版 CodeWorks ERP（代码 $ErpOldResult），因此未安装新版本。您的数据是安全的。$\r$\n$\r$\n请在此电脑的所有用户中关闭 CodeWorks ERP，然后重试。如果仍然失败，请重新启动 Windows 并再次运行此安装程序。"
LangString erpOldRemoving 1041 "以前のバージョンを削除しています。データはそのまま残ります。"
LangString erpOldFailed 1041 "以前のバージョンの CodeWorks ERP を削除できなかったため（コード $ErpOldResult）、新しいバージョンはインストールされていません。データは安全です。$\r$\n$\r$\nこの PC のすべてのユーザーで CodeWorks ERP を終了してから、もう一度お試しください。それでも失敗する場合は、Windows を再起動してこのインストーラーをもう一度実行してください。"
LangString erpOldRemoving 1081 "पिछला संस्करण हटाया जा रहा है। आपका डेटा सुरक्षित रहेगा।"
LangString erpOldFailed 1081 "CodeWorks ERP का पिछला संस्करण हटाया नहीं जा सका (कोड $ErpOldResult), इसलिए नया संस्करण इंस्टॉल नहीं हुआ। आपका डेटा सुरक्षित है।$\r$\n$\r$\nइस कंप्यूटर के हर यूज़र में CodeWorks ERP बंद करें और दोबारा कोशिश करें। फिर भी न हो, तो Windows रीस्टार्ट करके यह इंस्टॉलर फिर से चलाएँ।"

; $ErpNewer is the newer version that was found on this PC.
LangString erpAppOpen 1033 "CodeWorks ERP is open and has to close first.$\r$\n$\r$\nClick OK to close it. If you have unsaved work, CodeWorks ERP asks you about it."
LangString erpAppWaiting 1033 "Waiting for CodeWorks ERP to close..."
LangString erpAppStillOpen 1033 "CodeWorks ERP is still open.$\r$\n$\r$\nFinish your work and close it, also for other users of this PC. Then click Retry."
LangString erpAppCancelled 1033 "Stopped, because CodeWorks ERP is still open. Your data is safe."
LangString erpOlder 1033 "This installer is for an older version. CodeWorks ERP $ErpNewer is or was installed on this PC, and an older version cannot read its data, so nothing was installed.$\r$\n$\r$\nYour data is safe. Get the latest version from https://erp.codeworks.co.id"
LangString erpOldElsewhere 1033 "The previous version of CodeWorks ERP is in a folder that this installer does not remove by itself:$\r$\n$ErpOldDir$\r$\n$\r$\nRemove it in Windows Settings, under Apps. Your data is kept. Then run this installer again."
LangString erpDataStays 1033 "Your data is not deleted. The companies and backups of each Windows user stay in this folder:$\r$\n$\r$\n%APPDATA%\com.codeworks.erp.desktop$\r$\n$\r$\nInstall CodeWorks ERP again to go on with them. If you never need them again, delete the folder yourself."
LangString erpDataKept 1033 "Your data was kept in %APPDATA%\com.codeworks.erp.desktop"

LangString erpAppOpen 1057 "CodeWorks ERP sedang terbuka dan harus ditutup dahulu.$\r$\n$\r$\nKlik OK untuk menutupnya. Jika ada pekerjaan yang belum disimpan, CodeWorks ERP akan menanyakannya."
LangString erpAppWaiting 1057 "Menunggu CodeWorks ERP ditutup..."
LangString erpAppStillOpen 1057 "CodeWorks ERP masih terbuka.$\r$\n$\r$\nSelesaikan pekerjaan Anda lalu tutup aplikasinya, juga di akun lain pada komputer ini. Setelah itu klik tombol untuk mencoba lagi."
LangString erpAppCancelled 1057 "Dihentikan karena CodeWorks ERP masih terbuka. Data Anda aman."
LangString erpOlder 1057 "Pemasang ini untuk versi yang lebih lama. CodeWorks ERP $ErpNewer sedang atau pernah terpasang di komputer ini, dan versi lama tidak dapat membaca datanya, jadi tidak ada yang dipasang.$\r$\n$\r$\nData Anda aman. Unduh versi terbaru dari https://erp.codeworks.co.id"
LangString erpOldElsewhere 1057 "Versi CodeWorks ERP sebelumnya ada di folder yang tidak dihapus sendiri oleh pemasang ini:$\r$\n$ErpOldDir$\r$\n$\r$\nHapus versi itu di Pengaturan Windows, bagian Aplikasi. Data Anda tetap disimpan. Lalu jalankan pemasang ini lagi."
LangString erpDataStays 1057 "Data Anda tidak dihapus. Data perusahaan dan cadangan setiap pengguna Windows tetap ada di folder ini:$\r$\n$\r$\n%APPDATA%\com.codeworks.erp.desktop$\r$\n$\r$\nPasang CodeWorks ERP lagi untuk melanjutkannya. Jika tidak akan pernah diperlukan lagi, hapus sendiri folder tersebut."
LangString erpDataKept 1057 "Data Anda tetap disimpan di %APPDATA%\com.codeworks.erp.desktop"

LangString erpAppOpen 3082 "CodeWorks ERP está abierto y primero debe cerrarse.$\r$\n$\r$\nHaga clic en Aceptar para cerrarlo. Si tiene cambios sin guardar, CodeWorks ERP le preguntará qué hacer."
LangString erpAppWaiting 3082 "Esperando a que se cierre CodeWorks ERP..."
LangString erpAppStillOpen 3082 "CodeWorks ERP sigue abierto.$\r$\n$\r$\nTermine su trabajo y ciérrelo, también en las demás cuentas de este PC. Después haga clic en Reintentar."
LangString erpAppCancelled 3082 "Detenido porque CodeWorks ERP sigue abierto. Sus datos están a salvo."
LangString erpOlder 3082 "Este instalador es de una versión anterior. CodeWorks ERP $ErpNewer está o estuvo instalado en este PC, y una versión anterior no puede leer sus datos, así que no se instaló nada.$\r$\n$\r$\nSus datos están a salvo. Descargue la última versión en https://erp.codeworks.co.id"
LangString erpOldElsewhere 3082 "La versión anterior de CodeWorks ERP está en una carpeta que este instalador no quita por sí mismo:$\r$\n$ErpOldDir$\r$\n$\r$\nQuítela en Configuración de Windows, en Aplicaciones. Sus datos se conservan. Después ejecute de nuevo este instalador."
LangString erpDataStays 3082 "Sus datos no se eliminan. Las empresas y las copias de seguridad de cada usuario de Windows siguen en esta carpeta:$\r$\n$\r$\n%APPDATA%\com.codeworks.erp.desktop$\r$\n$\r$\nInstale CodeWorks ERP de nuevo para seguir con ellos. Si no los necesitará nunca más, elimine usted mismo la carpeta."
LangString erpDataKept 3082 "Sus datos se conservaron en %APPDATA%\com.codeworks.erp.desktop"

LangString erpAppOpen 1046 "O CodeWorks ERP está aberto e precisa ser fechado primeiro.$\r$\n$\r$\nClique em OK para fechá-lo. Se houver trabalho não salvo, o CodeWorks ERP perguntará o que fazer."
LangString erpAppWaiting 1046 "Aguardando o CodeWorks ERP fechar..."
LangString erpAppStillOpen 1046 "O CodeWorks ERP ainda está aberto.$\r$\n$\r$\nTermine seu trabalho e feche-o, também nas outras contas deste PC. Depois clique em Repetir."
LangString erpAppCancelled 1046 "Interrompido porque o CodeWorks ERP ainda está aberto. Seus dados estão seguros."
LangString erpOlder 1046 "Este instalador é de uma versão mais antiga. O CodeWorks ERP $ErpNewer está ou esteve instalado neste PC, e uma versão mais antiga não consegue ler os dados dele, por isso nada foi instalado.$\r$\n$\r$\nSeus dados estão seguros. Baixe a versão mais recente em https://erp.codeworks.co.id"
LangString erpOldElsewhere 1046 "A versão anterior do CodeWorks ERP está em uma pasta que este instalador não remove sozinho:$\r$\n$ErpOldDir$\r$\n$\r$\nRemova-a nas Configurações do Windows, em Aplicativos. Seus dados são mantidos. Depois execute este instalador novamente."
LangString erpDataStays 1046 "Seus dados não são excluídos. As empresas e os backups de cada usuário do Windows continuam nesta pasta:$\r$\n$\r$\n%APPDATA%\com.codeworks.erp.desktop$\r$\n$\r$\nInstale o CodeWorks ERP de novo para continuar com eles. Se nunca mais precisar deles, exclua a pasta você mesmo."
LangString erpDataKept 1046 "Seus dados foram mantidos em %APPDATA%\com.codeworks.erp.desktop"

LangString erpAppOpen 1036 "CodeWorks ERP est ouvert et doit d'abord être fermé.$\r$\n$\r$\nCliquez sur OK pour le fermer. Si du travail n'est pas enregistré, CodeWorks ERP vous demandera quoi faire."
LangString erpAppWaiting 1036 "En attente de la fermeture de CodeWorks ERP..."
LangString erpAppStillOpen 1036 "CodeWorks ERP est encore ouvert.$\r$\n$\r$\nTerminez votre travail et fermez-le, aussi dans les autres sessions de ce PC. Cliquez ensuite sur Réessayer."
LangString erpAppCancelled 1036 "Arrêté, car CodeWorks ERP est encore ouvert. Vos données sont intactes."
LangString erpOlder 1036 "Ce programme installe une version plus ancienne. CodeWorks ERP $ErpNewer est ou a été installé sur ce PC, et une version plus ancienne ne peut pas lire ses données. Rien n'a donc été installé.$\r$\n$\r$\nVos données sont intactes. Téléchargez la dernière version sur https://erp.codeworks.co.id"
LangString erpOldElsewhere 1036 "La version précédente de CodeWorks ERP se trouve dans un dossier que ce programme d'installation ne supprime pas lui-même :$\r$\n$ErpOldDir$\r$\n$\r$\nSupprimez-la dans les Paramètres de Windows, sous Applications. Vos données sont conservées. Relancez ensuite ce programme d'installation."
LangString erpDataStays 1036 "Vos données ne sont pas supprimées. Les sociétés et les sauvegardes de chaque utilisateur Windows restent dans ce dossier :$\r$\n$\r$\n%APPDATA%\com.codeworks.erp.desktop$\r$\n$\r$\nRéinstallez CodeWorks ERP pour les retrouver. Si vous n'en aurez plus jamais besoin, supprimez vous-même ce dossier."
LangString erpDataKept 1036 "Vos données ont été conservées dans %APPDATA%\com.codeworks.erp.desktop"

LangString erpAppOpen 1031 "CodeWorks ERP ist geöffnet und muss zuerst geschlossen werden.$\r$\n$\r$\nKlicken Sie auf OK, um es zu schließen. Bei nicht gespeicherten Änderungen fragt CodeWorks ERP vorher nach."
LangString erpAppWaiting 1031 "Warten, bis CodeWorks ERP geschlossen ist..."
LangString erpAppStillOpen 1031 "CodeWorks ERP ist noch geöffnet.$\r$\n$\r$\nBeenden Sie Ihre Arbeit und schließen Sie es, auch bei anderen Benutzern dieses PCs. Klicken Sie dann auf Wiederholen."
LangString erpAppCancelled 1031 "Abgebrochen, weil CodeWorks ERP noch geöffnet ist. Ihre Daten sind sicher."
LangString erpOlder 1031 "Dieses Installationsprogramm enthält eine ältere Version. CodeWorks ERP $ErpNewer ist oder war auf diesem PC installiert, und eine ältere Version kann dessen Daten nicht lesen. Daher wurde nichts installiert.$\r$\n$\r$\nIhre Daten sind sicher. Laden Sie die neueste Version von https://erp.codeworks.co.id herunter."
LangString erpOldElsewhere 1031 "Die vorherige Version von CodeWorks ERP liegt in einem Ordner, den dieses Installationsprogramm nicht selbst entfernt:$\r$\n$ErpOldDir$\r$\n$\r$\nEntfernen Sie sie in den Windows-Einstellungen unter Apps. Ihre Daten bleiben erhalten. Führen Sie dann dieses Installationsprogramm noch einmal aus."
LangString erpDataStays 1031 "Ihre Daten werden nicht gelöscht. Die Firmen und Sicherungen jedes Windows-Benutzers bleiben in diesem Ordner:$\r$\n$\r$\n%APPDATA%\com.codeworks.erp.desktop$\r$\n$\r$\nInstallieren Sie CodeWorks ERP erneut, um damit weiterzuarbeiten. Wenn Sie sie nie wieder brauchen, löschen Sie den Ordner selbst."
LangString erpDataKept 1031 "Ihre Daten wurden behalten in %APPDATA%\com.codeworks.erp.desktop"

LangString erpAppOpen 2052 "CodeWorks ERP 正在运行，需要先关闭。$\r$\n$\r$\n点击“确定”将其关闭。如果有未保存的内容，CodeWorks ERP 会先询问您。"
LangString erpAppWaiting 2052 "正在等待 CodeWorks ERP 关闭..."
LangString erpAppStillOpen 2052 "CodeWorks ERP 仍在运行。$\r$\n$\r$\n请完成您的工作并将其关闭，此电脑的其他用户也需要关闭。然后点击“重试”。"
LangString erpAppCancelled 2052 "已停止，因为 CodeWorks ERP 仍在运行。您的数据是安全的。"
LangString erpOlder 2052 "此安装程序的版本较旧。此电脑上安装着或曾经安装过 CodeWorks ERP $ErpNewer，旧版本无法读取它的数据，因此未安装任何内容。$\r$\n$\r$\n您的数据是安全的。请从 https://erp.codeworks.co.id 下载最新版本。"
LangString erpOldElsewhere 2052 "旧版 CodeWorks ERP 所在的文件夹不能由此安装程序自动移除：$\r$\n$ErpOldDir$\r$\n$\r$\n请在 Windows 设置的“应用”中将其卸载，您的数据会保留。然后再次运行此安装程序。"
LangString erpDataStays 2052 "您的数据不会被删除。每个 Windows 用户的公司数据和备份都保留在此文件夹中：$\r$\n$\r$\n%APPDATA%\com.codeworks.erp.desktop$\r$\n$\r$\n重新安装 CodeWorks ERP 即可继续使用。如果以后不再需要，请自行删除该文件夹。"
LangString erpDataKept 2052 "您的数据保留在 %APPDATA%\com.codeworks.erp.desktop"

LangString erpAppOpen 1041 "CodeWorks ERP が開いています。先に終了する必要があります。$\r$\n$\r$\nOK をクリックすると終了します。保存していない内容がある場合は、CodeWorks ERP が確認します。"
LangString erpAppWaiting 1041 "CodeWorks ERP が終了するのを待っています..."
LangString erpAppStillOpen 1041 "CodeWorks ERP がまだ開いています。$\r$\n$\r$\n作業を終えて CodeWorks ERP を終了してください。この PC のほかのユーザーでも終了が必要です。そのあと［再試行］をクリックしてください。"
LangString erpAppCancelled 1041 "CodeWorks ERP がまだ開いているため、中止しました。データは安全です。"
LangString erpOlder 1041 "このインストーラーは古いバージョンです。この PC には CodeWorks ERP $ErpNewer がインストールされているか、以前インストールされていました。古いバージョンではそのデータを読み込めないため、何もインストールしていません。$\r$\n$\r$\nデータは安全です。最新バージョンは https://erp.codeworks.co.id からダウンロードしてください。"
LangString erpOldElsewhere 1041 "以前のバージョンの CodeWorks ERP は、このインストーラーでは自動的に削除できないフォルダーにあります。$\r$\n$ErpOldDir$\r$\n$\r$\nWindows の設定の［アプリ］から削除してください。データはそのまま残ります。そのあと、このインストーラーをもう一度実行してください。"
LangString erpDataStays 1041 "データは削除されません。各 Windows ユーザーの会社データとバックアップは、次のフォルダーに残ります。$\r$\n$\r$\n%APPDATA%\com.codeworks.erp.desktop$\r$\n$\r$\nCodeWorks ERP をもう一度インストールすると、続きから使えます。今後まったく必要がない場合は、ご自身でフォルダーを削除してください。"
LangString erpDataKept 1041 "データは %APPDATA%\com.codeworks.erp.desktop に残っています"

LangString erpAppOpen 1081 "CodeWorks ERP खुला है और पहले उसे बंद करना होगा।$\r$\n$\r$\nउसे बंद करने के लिए OK पर क्लिक करें। अगर कोई काम सेव नहीं हुआ है, तो CodeWorks ERP आपसे पूछेगा।"
LangString erpAppWaiting 1081 "CodeWorks ERP के बंद होने का इंतज़ार है..."
LangString erpAppStillOpen 1081 "CodeWorks ERP अभी भी खुला है।$\r$\n$\r$\nअपना काम पूरा करके उसे बंद करें, इस कंप्यूटर के दूसरे यूज़र में भी। फिर दोबारा कोशिश करने वाले बटन पर क्लिक करें।"
LangString erpAppCancelled 1081 "रोक दिया गया, क्योंकि CodeWorks ERP अभी भी खुला है। आपका डेटा सुरक्षित है।"
LangString erpOlder 1081 "यह इंस्टॉलर पुराने संस्करण का है। इस कंप्यूटर पर CodeWorks ERP $ErpNewer इंस्टॉल है या पहले था, और पुराना संस्करण उसका डेटा नहीं पढ़ सकता, इसलिए कुछ भी इंस्टॉल नहीं किया गया।$\r$\n$\r$\nआपका डेटा सुरक्षित है। नया संस्करण https://erp.codeworks.co.id से डाउनलोड करें।"
LangString erpOldElsewhere 1081 "CodeWorks ERP का पिछला संस्करण ऐसे फ़ोल्डर में है जिसे यह इंस्टॉलर खुद नहीं हटाता:$\r$\n$ErpOldDir$\r$\n$\r$\nउसे Windows सेटिंग्स में ऐप्स से हटाएँ। आपका डेटा बना रहेगा। फिर यह इंस्टॉलर दोबारा चलाएँ।"
LangString erpDataStays 1081 "आपका डेटा नहीं हटाया जाता। हर Windows यूज़र की कंपनियाँ और बैकअप इस फ़ोल्डर में रहते हैं:$\r$\n$\r$\n%APPDATA%\com.codeworks.erp.desktop$\r$\n$\r$\nउन्हें फिर से इस्तेमाल करने के लिए CodeWorks ERP दोबारा इंस्टॉल करें। अगर उनकी कभी ज़रूरत नहीं होगी, तो फ़ोल्डर खुद हटा दें।"
LangString erpDataKept 1081 "आपका डेटा %APPDATA%\com.codeworks.erp.desktop में रखा गया है"

; ---------------------------------------------------------------------------
; Three macros are replaced below. Tauri's template uses them after this file
; is included, so the replacement is what ends up in the installer. If one is
; renamed in a later version, "!macroundef" stops the build.

; Tauri's own version of this ends the app through Restart Manager, without
; the question about unsaved work. This one only ever asks the app to close.
; Used by the template for setup and uninstall, and below for 0.1.0.
!macroundef CheckIfAppIsRunning
!macro CheckIfAppIsRunning executablePath productName
  StrCpy $ErpExe "${executablePath}"
  !ifdef __UNINSTALL__
    Call un.ErpCloseApp
  !else
    Call ErpCloseApp
  !endif
!macroend

; The page "Already installed" offers to uninstall first, and preselects it.
; Skip it: the new files simply go over the old ones. ErpGuiInit has already
; refused an older version. Tauri sets this header just before it draws the
; page, or before it acts on it with /P.
!macroundef MUI_HEADER_TEXT
!macro MUI_HEADER_TEXT TEXT SUBTEXT
  !if "${__FUNCTION__}" == "PageReinstall"
    Abort
  !else
    SendMessage $mui.Header.Text ${WM_SETTEXT} 0 "STR:${TEXT}"
    SendMessage $mui.Header.SubText ${WM_SETTEXT} 0 "STR:${SUBTEXT}"
  !endif
!macroend

; The first uninstall page, without the checkbox "Delete the application data"
; that Tauri adds: it would delete every company and its backups. The text says
; where they stay. This is also the place for our functions, because the names
; and variables of the template exist from here on.
!macroundef MUI_UNPAGE_CONFIRM
!macro MUI_UNPAGE_CONFIRM
  !insertmacro ERP_CLOSE_APP ""
  !insertmacro ERP_CLOSE_APP "un."
  !insertmacro ERP_REFUSE_OLDER

  !undef MUI_PAGE_CUSTOMFUNCTION_SHOW
  !undef MUI_PAGE_CUSTOMFUNCTION_LEAVE
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW un.ErpConfirmShow
  !insertmacro MUI_UNPAGE_INIT
  !insertmacro MUI_PAGEDECLARATION_CONFIRM

  Function un.ErpConfirmShow
    ; Below the folder name, down to the end of the page.
    System::Call '*(i, i, i, i) p .r0'
    System::Call 'user32::GetWindowRect(p $mui.UnConfirmPage.Directory, p r0)'
    System::Call 'user32::MapWindowPoints(p 0, p $mui.UnConfirmPage, p r0, i 2)'
    System::Call '*$0(i, i, i, i .r1)'
    System::Call 'user32::GetClientRect(p $mui.UnConfirmPage, p r0)'
    System::Call '*$0(i, i, i .r2, i .r3)'
    System::Free $0
    IntOp $1 $1 + 12
    IntOp $3 $3 - $1
    ; A read-only edit box, so that the folder name can be copied:
    ; WS_CHILD | WS_VISIBLE | WS_TABSTOP | ES_READONLY | ES_MULTILINE
    System::Call 'user32::CreateWindowEx(i 0, w "EDIT", w "$(erpDataStays)", i 0x50010804, i 0, i r1, i r2, i r3, p $mui.UnConfirmPage, p 0, p 0, p 0) p .r1'
    SendMessage $mui.UnConfirmPage ${WM_GETFONT} 0 0 $0
    SendMessage $1 ${WM_SETFONT} $0 1
  FunctionEnd
!macroend

!macro ERP_CLOSE_APP UN
  ; Returns once $ErpExe is closed, or stops the whole setup. Never ends the
  ; app by force.
  Function ${UN}ErpCloseApp
    Call ${UN}ErpIsOpen
    ${If} $ErpOpen = 0
      Return
    ${EndIf}

    ${IfNot} ${Silent}
    ${AndIf} $PassiveMode != 1
      MessageBox MB_OKCANCEL|MB_ICONINFORMATION "$(erpAppOpen)" IDOK erp_ask
      Abort "$(erpAppCancelled)"
    ${EndIf}

    erp_ask:
      DetailPrint "$(erpAppWaiting)"
      Call ${UN}ErpAskToClose
      StrCpy $ErpTries 0
      ${Do}
        Sleep 500
        Call ${UN}ErpIsOpen
        ${If} $ErpOpen = 0
          Return
        ${EndIf}
        IntOp $ErpTries $ErpTries + 1
      ${LoopUntil} $ErpTries >= 60

      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(erpAppStillOpen)" /SD IDCANCEL IDCANCEL erp_cancelled
      Call ${UN}ErpIsOpen
      ${If} $ErpOpen = 0
        Return
      ${EndIf}
      Goto erp_ask
    erp_cancelled:
      Abort "$(erpAppCancelled)"
  FunctionEnd

  ; Windows refuses to open a running program for writing, whoever runs it.
  Function ${UN}ErpIsOpen
    StrCpy $ErpOpen 0
    ${If} ${FileExists} "$ErpExe"
      ClearErrors
      FileOpen $0 "$ErpExe" a
      ${If} ${Errors}
        StrCpy $ErpOpen 1
      ${Else}
        FileClose $0
      ${EndIf}
    ${EndIf}
    ClearErrors
  FunctionEnd

  ; The same message as the X of the window. Windows that cannot be closed now
  ; are left alone: behind an open question, or while old data is being moved
  ; (that window has its X switched off).
  Function ${UN}ErpAskToClose
    StrCpy $ErpWindow 0
    ${Do}
      System::Call 'user32::FindWindowEx(p 0, p $ErpWindow, p 0, p 0) p .s'
      Pop $ErpWindow
      ${If} $ErpWindow = 0
        ${ExitDo}
      ${EndIf}

      System::Call 'user32::IsWindowVisible(p $ErpWindow) i .r0'
      System::Call 'user32::IsWindowEnabled(p $ErpWindow) i .r1'
      System::Call 'user32::GetWindow(p $ErpWindow, i 4) p .r2' ; GW_OWNER
      ${If} $0 = 0
      ${OrIf} $1 = 0
      ${OrIf} $2 <> 0
        ${Continue}
      ${EndIf}

      System::Call 'user32::GetWindowThreadProcessId(p $ErpWindow, *i .r0)'
      System::Call 'kernel32::OpenProcess(i 0x1000, i 0, i r0) p .r1' ; PROCESS_QUERY_LIMITED_INFORMATION
      ${If} $1 = 0
        ${Continue}
      ${EndIf}
      StrCpy $2 ""
      System::Call 'kernel32::QueryFullProcessImageNameW(p r1, i 0, w .r2, *i ${NSIS_MAX_STRLEN})'
      System::Call 'kernel32::CloseHandle(p r1)'
      ${If} $2 != $ErpExe
        ${Continue}
      ${EndIf}

      ; The app's helper window counts as visible too. It has no title bar, and
      ; without it the app can never end.
      System::Call 'user32::GetWindowLong(p $ErpWindow, i -16) i .r0' ; GWL_STYLE
      IntOp $0 $0 & 0x80000 ; WS_SYSMENU
      ${If} $0 = 0
        ${Continue}
      ${EndIf}

      System::Call 'user32::GetSystemMenu(p $ErpWindow, i 0) p .r0'
      System::Call 'user32::GetMenuState(p r0, i 0xF060, i 0) i .r1' ; SC_CLOSE
      IntOp $2 $1 & 3 ; MF_GRAYED | MF_DISABLED
      ${If} $1 <> -1
      ${AndIf} $2 <> 0
        ${Continue}
      ${EndIf}

      ; In front, so that its question about unsaved work is seen.
      System::Call 'user32::IsIconic(p $ErpWindow) i .r0'
      ${If} $0 <> 0
        System::Call 'user32::ShowWindowAsync(p $ErpWindow, i 9)' ; SW_RESTORE
      ${EndIf}
      System::Call 'user32::SetForegroundWindow(p $ErpWindow)'
      System::Call 'user32::PostMessage(p $ErpWindow, i 0x10, p 0, p 0)' ; WM_CLOSE
    ${Loop}
  FunctionEnd
!macroend

; An older version cannot read the database of a newer one. The version is
; kept in our own key, which stays after uninstalling, like the data does.
!macro ERP_REFUSE_OLDER
  Function ErpFindNewer
    StrCpy $ErpNewer ""
    ReadRegStr $0 SHCTX "${MANUPRODUCTKEY}" "LastVersion"
    ${If} $0 == ""
      ReadRegStr $0 SHCTX "${UNINSTKEY}" "DisplayVersion"
    ${EndIf}
    ${If} $0 != ""
      nsis_tauri_utils::SemverCompare "${VERSION}" $0
      Pop $1
      ${If} $1 = -1
        StrCpy $ErpNewer $0
      ${EndIf}
    ${EndIf}
  FunctionEnd

  ; Before the first page. Does not run with /S; NSIS_HOOK_PREINSTALL does.
  Function ErpGuiInit
    Call ErpFindNewer
    ${If} $ErpNewer != ""
      MessageBox MB_OK|MB_ICONSTOP "$(erpOlder)"
      Quit
    ${EndIf}
  FunctionEnd
!macroend
!define MUI_CUSTOMFUNCTION_GUIINIT ErpGuiInit

; ---------------------------------------------------------------------------

!macro NSIS_HOOK_PREINSTALL
  Call ErpFindNewer
  ${If} $ErpNewer != ""
    Abort "$(erpOlder)"
  ${EndIf}

  ReadRegStr $ErpOldKey HKLM "${ERP_OLD_UNINSTKEY}" "UninstallString"
  ${If} $ErpOldKey != ""
    ReadRegStr $ErpOldDir HKLM "${ERP_OLD_INSTKEY}" "InstallLocation"
    ${If} $ErpOldDir == ""
      StrCpy $ErpOldDir "$PROGRAMFILES64\${PRODUCTNAME}"
    ${EndIf}

    ${If} ${FileExists} "$ErpOldDir\${ERP_OLD_UNINSTALLER}"
      ; This setup has administrator rights. Only run a program from a folder
      ; that needs those rights to change; 0.1.0 could be put anywhere.
      StrLen $0 "$PROGRAMFILES64\"
      StrCpy $1 $ErpOldDir $0
      StrLen $0 "$PROGRAMFILES32\"
      StrCpy $2 $ErpOldDir $0
      ${If} $1 != "$PROGRAMFILES64\"
      ${AndIf} $2 != "$PROGRAMFILES32\"
        MessageBox MB_OK|MB_ICONEXCLAMATION "$(erpOldElsewhere)" /SD IDOK
        Abort "$(erpOldElsewhere)"
      ${EndIf}

      ; Asks before closing the old app; Cancel stops here with nothing changed.
      !insertmacro CheckIfAppIsRunning "$ErpOldDir\CodeWorks ERP.exe" "${PRODUCTNAME}"

      DetailPrint "$(erpOldRemoving)"

      ; The desktop shortcut and taskbar pins stay valid only when the new app
      ; goes to the same folder: the program keeps its file name.
      StrCpy $ErpOldFlags "/S /KEEP_APP_DATA /allusers --updated"
      ${If} $ErpOldDir == $INSTDIR
        StrCpy $ErpOldFlags "$ErpOldFlags --keep-shortcuts"
      ${EndIf}

      ; Leave the folder that is about to be deleted. Not $PLUGINSDIR: that is
      ; in the user's own temp folder, where the copy could be swapped.
      SetOutPath "${ERP_OLD_COPYDIR}"
      CopyFiles /SILENT "$ErpOldDir\${ERP_OLD_UNINSTALLER}" "${ERP_OLD_COPYDIR}\uninstall.exe"

      StrCpy $ErpOldTries 0
      erp_old_retry:
        IntOp $ErpOldTries $ErpOldTries + 1
        ClearErrors
        ExecWait '"${ERP_OLD_COPYDIR}\uninstall.exe" $ErpOldFlags _?=$ErpOldDir' $ErpOldResult
        ${If} ${Errors}
          StrCpy $ErpOldResult "start"
        ${EndIf}

        ; It removes its registry key last, so that is the proof it finished.
        ReadRegStr $ErpOldKey HKLM "${ERP_OLD_UNINSTKEY}" "UninstallString"
        ${If} $ErpOldResult != 0
        ${OrIf} $ErpOldKey != ""
          ${If} $ErpOldTries < 3
            Sleep 1000
            Goto erp_old_retry
          ${EndIf}
          MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(erpOldFailed)" /SD IDCANCEL IDRETRY erp_old_retry
          SetOutPath $INSTDIR
          Delete "${ERP_OLD_COPYDIR}\uninstall.exe"
          RMDir "${ERP_OLD_COPYDIR}"
          Abort "$(erpOldFailed)"
        ${EndIf}

      SetOutPath $INSTDIR
      Delete "${ERP_OLD_COPYDIR}\uninstall.exe"
      RMDir "${ERP_OLD_COPYDIR}"
    ${Else}
      ; Its uninstaller is gone, so only the dead entry in Windows' app list is
      ; left to clean up. The new files go over whatever remains.
      DeleteRegKey HKLM "${ERP_OLD_UNINSTKEY}"
      DeleteRegKey HKLM "${ERP_OLD_INSTKEY}"
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr SHCTX "${MANUPRODUCTKEY}" "LastVersion" "${VERSION}"
!macroend

; Tauri deletes the data when this is 1. Nothing sets it any more, but never
; let that depend on the page above alone.
!macro NSIS_HOOK_PREUNINSTALL
  StrCpy $DeleteAppDataCheckboxState 0
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    DetailPrint "$(erpDataKept)"
  ${EndIf}
!macroend

# Guide de prise en main de CodeWorks ERP

[English](en.md) · [Bahasa Indonesia](id.md) · [Español](es.md) · [Português (Brasil)](pt.md) · **Français** · [Deutsch](de.md) · [简体中文](zh.md) · [日本語](ja.md) · [हिन्दी](hi.md)

Ce guide accompagne un nouvel utilisateur de l'installation à la première vente, puis explique chaque fonction, page par page. Aucune connaissance en comptabilité n'est nécessaire. Lisez dans l'ordre jusqu'à **Votre premier jour**, puis servez-vous du reste comme référence.

Les exemples mettent en scène Kopi Senja, un distributeur de café en Indonésie. Il achète 20 sacs de café en grains et en vend 5. Vous pouvez suivre avec ces chiffres ou utiliser les vôtres.

**Il vous faut :** un PC sous Windows et le fichier d'installation. L'application garde toutes ses données sur ce PC et fonctionne sans Internet.

> [!WARNING]
> Si vous suivez l'exemple, utilisez une entreprise d'essai, pas la vraie. Une fois comptabilisée, une facture reste enregistrée, et vous ne pouvez plus changer le pays ni la devise.

## Installer l'application et configurer votre entreprise

Lancez le programme d'installation et suivez les étapes. Ouvrez ensuite CodeWorks ERP depuis le menu Démarrer. À la première ouverture, l'application vous demande quatre choses :

1. **Langue.** Choisissez l'une des neuf langues et cliquez sur **Continuer**. Ce guide utilise le français.
2. **Votre compte.** Choisissez un nom d'utilisateur et un mot de passe d'au moins 8 caractères, puis cliquez sur **Créer le compte**. C'est le compte administrateur.
3. **Votre entreprise.** Saisissez `Kopi Senja` comme nom de l'entreprise. Choisissez l'Indonésie comme pays et IDR comme devise, puis cliquez sur **Continuer**.
4. **Vos modules.** Cliquez sur **Négoce ou distribution**. L'application coche les modules adaptés à ce type d'activité. Cliquez sur **Commencer avec CodeWorks ERP**.

Une fenêtre intitulée **Vos comptes sont prêts** s'affiche. Cliquez sur **Ignorer pour le moment** pour suivre ce guide, ou faites d'abord la visite d'une minute.

> [!WARNING]
> L'application affiche ensuite votre **code de récupération**, une seule fois. Notez-le et gardez-le ailleurs que sur cet ordinateur : il permet de définir un nouveau mot de passe en cas d'oubli. Il n'y a pas d'e-mail de réinitialisation, car votre compte n'existe que sur votre PC.

## Se repérer dans l'application

Vous arrivez sur le **Tableau de bord**, qui affiche les ventes, le bénéfice et ce que vos clients vous doivent. Le menu de gauche est organisé selon le travail à faire :

| Groupe du menu | Pages | À quoi il sert |
| --- | --- | --- |
| Ventes et clients | Caisse de vente au détail (POS), Ventes, Clients, CRM | Vendre, facturer et voir qui vous doit de l'argent |
| Achats et stock | Achats, Fournisseurs, Stock | Enregistrer vos achats et vérifier le stock |
| Opérations | Fabrication, Projets, Construction | Fabriquer des produits et gérer les chantiers et projets de vos clients |
| Finances | Comptabilité, Rapprochement bancaire, Immobilisations, Rapports | Suivre le bénéfice, la trésorerie et les taxes |
| Personnel | Présences, Congés, Notes de frais, Paie | Suivre le temps de travail et payer le personnel |
| Système | Paramètres, Profil de l'entreprise, Sauvegarde, Journal d'audit, Corbeille | Gérer l'application et vos données |

Vous ne voyez que les modules choisis lors de la configuration. Un administrateur peut activer les autres dans **Paramètres > Modules** ; désactiver un module ne supprime rien.

Deux raccourcis vous évitent bien des clics :

- **Ctrl+K** cherche partout. Saisissez `Nouvelle facture` ou le nom d'un client, puis appuyez sur Entrée.
- **F1** ouvre l'aide de la page où vous êtes.

Sur le Tableau de bord, la liste **Premiers pas** coche chaque étape de configuration dès qu'elle est terminée. Cliquez sur Personnaliser dans le Tableau de bord pour ajouter, déplacer ou retirer des panneaux.

## Comment tout s'articule

Vous saisissez chaque information une seule fois. Quand vous comptabilisez une facture fournisseur ou client, le stock, la comptabilité et les rapports se mettent à jour.

```mermaid
flowchart TD
  suppliers["Fournisseurs"] --> purchasing["<b>Achats</b><br>commandes, factures, retours"]
  manufacturing["Fabrication"] --> inventory["<b>Stock</b><br>stock de chaque entrepôt"]
  crm["CRM, projets, caisse"] --> sales["<b>Ventes</b><br>commandes, factures, avoirs"]
  purchasing -- "entrées" --> inventory
  inventory -- "sorties" --> sales
  purchasing -- "ce que vous devez" --> accounting["<b>Comptabilité</b><br>écritures créées à chaque document comptabilisé"]
  inventory -- "valeur et coût du stock" --> accounting
  sales -- "vos revenus" --> accounting
  people["<b>Paie et notes de frais</b><br>salaires, remboursements"] --> accounting
  accounting --> reports["<b>Tableau de bord et Rapports</b><br>bénéfice, trésorerie, qui vous doit quoi, taxes"]
```

## Votre premier jour

Achetez 20 sacs de café, vendez-en 5 et obtenez une marge brute de Rp 250 000. Vous pouvez laisser tels quels les champs qui ne sont pas mentionnés ici.

### Ajouter un article, un client et un fournisseur

1. Ouvrez **Stock** et cliquez sur **Nouvel article**. Saisissez le nom `Arabica Beans 1 kg`, l'unité `sac`, le stock minimum `5`, le coût d'achat `100000` et le prix de vente `150000`. Cliquez sur **Enregistrer**.
2. Ouvrez **Clients** et cliquez sur **Nouveau client**. Saisissez le nom `Warung Melati` et des conditions de paiement de `30` jours. Cliquez sur **Enregistrer**.
3. Ouvrez **Fournisseurs** et cliquez sur **Nouveau fournisseur**. Saisissez le nom `Gayo Roasters` et des conditions de paiement de `14` jours. Cliquez sur **Enregistrer**.

### Acheter du stock

1. Ouvrez **Achats**, choisissez l'onglet **Factures** et cliquez sur **Nouvelle facture**.
2. Choisissez le fournisseur Gayo Roasters et l'article Arabica Beans, puis saisissez une quantité de `20`. Le coût et la taxe de 11 % se remplissent tout seuls.
3. Vérifiez que le total est de Rp 2 220 000, puis cliquez sur **Enregistrer**. La facture est maintenant un brouillon.
4. Cliquez sur **Comptabiliser**, puis de nouveau sur **Comptabiliser** pour confirmer. Les 20 sacs sont maintenant en stock.

> [!NOTE]
> Un brouillon ne change rien. C'est la comptabilisation qui met à jour votre stock et vos comptes. Ensuite, vous ne pouvez plus modifier le document ; vous pouvez seulement l'annuler ou le corriger.

### Vendre et se faire payer

1. Ouvrez **Ventes**, choisissez l'onglet **Factures** et cliquez sur **Nouvelle facture**.
2. Choisissez le client Warung Melati et l'article Arabica Beans, puis saisissez une quantité de `5`.
3. Vérifiez que le total est de Rp 832 500, puis cliquez sur **Enregistrer**.
4. Cliquez sur **Comptabiliser** et confirmez. Utilisez **Imprimer / PDF** pour remettre un exemplaire au client.
5. Quand l'argent arrive, cliquez sur **Encaisser un paiement**, choisissez Banque ou Caisse, puis cliquez sur **Enregistrer l'encaissement**. La facture porte maintenant la mention **Payée**.

Pour payer le fournisseur, ouvrez sa facture, cliquez sur **Payer la facture**, puis sur **Enregistrer le paiement**.

### Vérifier le résultat

Ouvrez **Rapports**. Le Compte de résultat affiche :

|  | Montant | D'où vient ce chiffre |
| --- | --: | --- |
| Chiffre d'affaires net | Rp 750 000 | 5 sacs à Rp 150 000, hors taxe |
| Coût des marchandises vendues | Rp 500 000 | 5 sacs à Rp 100 000 |
| Marge brute | Rp 250 000 | Chiffre d'affaires moins coût |

**Stock** affiche les 15 sacs restants, d'une valeur de Rp 1 500 000. La taxe que vous avez collectée n'est pas un revenu : elle ne compte donc pas dans le bénéfice.

## Ventes et clients

### Ventes

Tous les documents de vente se trouvent ici, avec un onglet par type. Seules la comptabilisation d'une facture et l'expédition d'un bon de livraison font sortir des marchandises du stock.

| Onglet | À quoi il sert |
| --- | --- |
| Devis | Une offre de prix. Quand le client accepte, transformez-la en commande ou en facture sans rien ressaisir |
| Commandes | Ce qu'un client a accepté d'acheter. Confirmez la commande, puis livrez-la et facturez-la |
| Bons de livraison | Les marchandises qui quittent votre entrepôt. Une commande peut partir en plusieurs livraisons |
| Factures | Ce que le client doit payer. Enregistrez ici les paiements, complets ou partiels |
| Avoirs | Les retours et les corrections de prix sur une facture comptabilisée |
| Factures récurrentes | Des brouillons créés pour vous chaque semaine ou chaque mois, pour les forfaits ou les abonnements |
| Listes de prix | Des prix spéciaux pour certains groupes de clients, comme les grossistes, avec des prix plus bas pour les grandes quantités |
| Commission | Ce que gagne chaque vendeur, calculé sur les ventes hors taxe, moins les retours |
| Balance âgée clients | Qui vous doit de l'argent, regroupé selon le retard |

Une erreur sur une facture comptabilisée ? Cliquez sur **Annuler** pour l'annuler entièrement, ou **Créer un avoir** pour en corriger une partie.

### Clients

La liste des clients affiche les coordonnées, les conditions de paiement, le solde impayé et la part en retard. Cliquez sur un client pour voir tous ses documents, enregistrer un seul paiement pour plusieurs factures avec **Encaisser un paiement**, ou imprimer un relevé depuis **Grand livre clients**.

Pour importer une liste existante, cliquez sur **Modèle**, remplissez le fichier Excel, puis cliquez sur **Importer**. Un aperçu s'affiche avant tout enregistrement.

### CRM

Le CRM suit une vente possible, du premier contact au devis.

1. Ajoutez la personne ou l'entreprise dans **Prospects**.
2. Cliquez sur **Nouvelle affaire** sur le prospect et saisissez la valeur attendue.
3. Dans l'onglet **Pipeline**, utilisez **Déplacer** à mesure que l'affaire avance.
4. Choisissez **Gagner**. L'application crée le client et un brouillon de devis.

Utilisez **Activités** pour les appels, les réunions et les tâches ; leurs rappels s'affichent dans la cloche en haut. Chaque membre du personnel ne voit que ses propres prospects et affaires ; les administrateurs voient ceux de tout le monde.

### Caisse de vente au détail (POS)

C'est une caisse rapide pour les magasins. Chaque vente est une facture payée : le stock et les comptes se mettent donc à jour tout seuls.

1. Cliquez sur **Ouvrir le poste** et saisissez les espèces déjà présentes dans le tiroir-caisse.
2. Scannez un code-barres ou saisissez une partie du nom de l'article.
3. Appuyez sur **F9** pour encaisser en espèces, par carte, par virement ou par QRIS.
4. En fin de journée, cliquez sur **Clôturer le poste** et saisissez les espèces que vous avez comptées. Tout écart est enregistré.

## Achats et stock

### Achats

Cette page couvre les achats, de la demande du personnel à la facture du fournisseur. Les petites entreprises n'ont souvent besoin que de l'onglet **Factures**.

| Onglet | À quoi il sert |
| --- | --- |
| Demandes | Le personnel demande un achat et un administrateur l'approuve |
| Bons de commande | Votre commande à un fournisseur. Elle ne change ni le stock ni ce que vous devez |
| Réceptions | Les marchandises qui arrivent avant leur facture. Le stock augmente tout de suite et vous créez la facture de cette réception plus tard |
| Factures | Ce que vous devez payer à un fournisseur. Si les marchandises n'ont pas encore été réceptionnées, comptabiliser la facture les ajoute aussi au stock |
| Coûts d'acquisition | Le transport, les droits de douane et les autres frais, répartis sur les marchandises concernées |
| Notes de débit (retours) | Les marchandises renvoyées à un fournisseur. Elles réduisent ce que vous devez |
| Balance âgée fournisseurs | Ce que vous devez, regroupé selon le retard |

### Fournisseurs

Cette liste fonctionne comme Clients, pour les entreprises auprès desquelles vous achetez. Définissez les conditions de paiement avec soin, car elles déterminent la date d'échéance de chaque facture. Ouvrez un fournisseur et cliquez sur **Payer les factures** pour en payer plusieurs à la fois.

### Stock

Cette page montre ce que vous stockez, en quelle quantité et pour quelle valeur. L'application évalue le stock à son coût d'achat moyen.

| Onglet | À quoi il sert |
| --- | --- |
| Articles | Vos produits et services, avec les prix et le stock minimum |
| Lots | Les lots et les numéros de série, avec les dates de péremption et l'historique de leur parcours |
| Réapprovisionnement | Suggère quoi acheter quand le stock baisse et crée des brouillons de bons de commande |
| Comptage et ajustements de stock | Comparez ce qui est en rayon avec l'application et corrigez l'écart |
| Transferts entre entrepôts | Déplacez des marchandises d'un entrepôt à l'autre |
| Entrepôts | Les lieux où vous gardez votre stock |

Pour suivre un article par lot ou par numéro de série, réglez **Suivi** au moment de le créer. Les ventes prélèvent alors d'abord le lot qui expire le premier.

### Fabrication

Utilisez cette page si vous fabriquez des produits à partir d'autres articles.

1. Dans **Nomenclatures**, indiquez les composants d'un produit fini, ainsi que la main-d'œuvre et les frais généraux.
2. Dans **Ordres de fabrication**, choisissez quoi fabriquer et en quelle quantité.
3. Terminez l'ordre de fabrication. Les composants sortent du stock et les produits finis y entrent à leur coût réel.

**Plan de production** compare les commandes au stock et crée des brouillons d'ordres de fabrication pour ce qui manque.

## Finances

### Comptabilité

Les factures clients, les factures fournisseurs et les paiements créent eux-mêmes leurs écritures comptables. La plupart du temps, vous n'avez donc pas à toucher à cette page.

| Onglet | À quoi il sert |
| --- | --- |
| Plan comptable | La liste des comptes, comme la caisse, les ventes et le loyer, avec leurs soldes |
| Journal | Toutes les écritures comptables. N'en ajoutez à la main que pour les soldes d'ouverture et les corrections |
| Balance générale et grand livre | Tous les soldes à une date donnée, ou toutes les transactions d'un compte |
| Caisse et banque | Vos caisses et vos comptes bancaires |
| Budget | Un plan annuel par compte, comparé chaque mois aux chiffres réels |

**Clôturer la période** verrouille tout jusqu'à une date donnée, pour que personne ne modifie par accident un mois terminé. Un administrateur peut la rouvrir.

### Rapprochement bancaire

Cette page compare votre relevé bancaire à vos comptes. Téléchargez le relevé au format CSV depuis votre banque en ligne, cliquez sur **Importer un relevé**, puis sur **Rapprocher automatiquement**. Rapprochez à la main les lignes restantes. Pour des frais bancaires qui ne sont pas encore dans vos comptes, utilisez **Comptabiliser depuis le relevé**.

### Immobilisations

Enregistrez ici le matériel, les véhicules et les bâtiments que vous gardez pendant des années. Chaque mois, cliquez sur **Lancer l'amortissement** pour enregistrer la part de leur coût qui a été consommée. Le lancer deux fois est sans danger, car les mois déjà enregistrés sont ignorés.

### Rapports

Chaque rapport peut être imprimé, enregistré en PDF ou exporté en CSV.

| Votre question | Rapport |
| --- | --- |
| Ai-je gagné de l'argent ? | Compte de résultat |
| Qu'est-ce que je possède et qu'est-ce que je dois ? | Bilan |
| Où est passé l'argent ? | Flux de trésorerie |
| Que s'est-il passé sur un compte ? | Grand livre |
| Qui achète le plus, et qu'est-ce qui se vend le mieux ? | Ventes par client, Ventes par article, Ventes par période |
| Où est-ce que je dépense le plus ? | Achats par fournisseur |
| Qui paie en retard, et à qui dois-je de l'argent ? | Balance âgée clients, Balance âgée fournisseurs |
| Combien vaut mon stock ? | Synthèse des stocks |
| Combien de TVA dois-je déclarer ? | TVA (PPN), avec un export e-Faktur pour l'Indonésie |

## Projets et construction

Ces deux pages affichent le bénéfice de chaque projet client. Chaque facturation crée un brouillon de facture, que vous vérifiez et comptabilisez dans Ventes.

|  | Projets | Construction |
| --- | --- | --- |
| Pour qui | Informatique, conseil et agences | Travaux de construction |
| Modes de facturation | Prix forfaitaire, heures travaillées ou forfait mensuel | Acompte, puis factures de situation selon un pourcentage du contrat |
| Ce qui est suivi | Tarifs de l'équipe, feuilles de temps, tâches et jalons | Budget comparé au coût réel, avenants et matériaux livrés sur le chantier |
| Particularité | Les heures peuvent être marquées comme non facturables | Une retenue de garantie est conservée jusqu'à la réception des travaux |

Rattachez les factures fournisseurs au projet pour qu'elles comptent dans ses coûts.

## Personnel

Ajoutez d'abord vos salariés dans **Paie > Salariés**. Pour qu'une personne puisse pointer, demander un congé ou envoyer une note de frais, reliez son compte utilisateur à sa fiche de salarié dans **Présences > Personnes**.

### Présences

Le personnel clique sur **Pointer l'arrivée** et **Pointer le départ**, ou un administrateur importe le fichier CSV d'une pointeuse à empreinte digitale ou à reconnaissance faciale. **Rapport mensuel** additionne les jours et les heures de chaque salarié.

### Congés

Le personnel clique sur **Demander un congé** et choisit le type et les dates. Les administrateurs approuvent les demandes, définissent les types de congé et fixent le nombre de jours de chaque personne. Un congé sans solde approuvé peut être déduit du salaire ; cette option reste désactivée tant que vous ne l'activez pas dans l'onglet **Paie** de la page Congés.

### Notes de frais

Le personnel demande le remboursement de ce qu'il a payé pour l'entreprise, avec des photos des justificatifs. Un administrateur approuve la note, puis la rembourse dans **À payer**. Avant la première note, ajoutez au moins un type de dépense dans **Catégories**.

### Paie

Les règles fiscales et sociales de la Paie sont celles de l'Indonésie : PPh 21, BPJS et la prime de fête THR.

1. Choisissez le mois et cliquez sur **Préparer la paie**. Chaque salarié actif reçoit une ligne.
2. Modifiez les lignes pour les heures supplémentaires, les primes ou les jours non payés.
3. Choisissez le compte bancaire et cliquez sur **Payer et comptabiliser**.
4. Imprimez les bulletins de paie et téléchargez le fichier de virement bancaire.

## Gérer l'application

Seuls les administrateurs voient ces pages. Avant votre première vraie facture, remplissez le profil de l'entreprise, vérifiez les numéros de document et configurez une copie de sauvegarde.

### Profil de l'entreprise et Paramètres

**Profil de l'entreprise** contient le nom, l'adresse, le numéro fiscal et le logo qui figurent sur vos documents. Tout le reste se trouve dans les onglets de **Paramètres** :

| Onglet | À quoi il sert |
| --- | --- |
| Localisation | La langue de l'application |
| Conception de documents | L'aspect des factures et des commandes : logo, couleurs, compte bancaire, signature et conditions |
| Numérotation des documents | La composition des numéros de facture et de commande, par exemple INV-001/2026 |
| Taux de change | Les taux à appliquer si vous achetez ou vendez en devise étrangère |
| Région et taxes | Le pays, la devise et les taux de taxe. La région ne peut plus changer après votre premier document |
| Facturation électronique | Vos informations pour les fichiers de facture électronique Peppol. L'application crée le fichier mais ne l'envoie pas |
| E-mail | Votre propre serveur de messagerie, pour envoyer des documents par e-mail depuis l'application |
| Modules | Activez ou désactivez des parties de l'application |
| Sociétés | Gérez plusieurs sociétés dans une seule application, chacune avec ses propres comptes |

### Utilisateurs

Ouvrez **Paramètres** et cliquez sur **Utilisateurs**, puis sur **Nouvel utilisateur**. Donnez à chaque personne son propre compte, pour savoir qui a fait quoi.

| Rôle | Ce qu'il permet |
| --- | --- |
| Utilisateur | Le travail quotidien, comme les ventes, les achats et le stock |
| Administrateur | Tout, y compris les utilisateurs, les paramètres, les sauvegardes et les approbations |

Quand une personne quitte l'entreprise, désactivez son compte. Son historique est conservé.

### Sauvegarde

L'application se sauvegarde chaque nuit et conserve les 7 copies les plus récentes. Cliquez sur **Lancer la sauvegarde** avant un changement important, comme une importation.

Ces copies se trouvent sur le même PC : elles ne servent donc à rien s'il tombe en panne ou s'il est volé. Sous **Copie automatique vers Google Drive / OneDrive**, cliquez sur **Configurer** pour garder une copie chiffrée ailleurs.

> [!WARNING]
> Notez le mot de passe de récupération de la copie chiffrée. Il vous le faudra pour restaurer vos données sur un nouveau PC. La restauration remplace tout ce qui a été saisi depuis cette sauvegarde.

### Journal d'audit et Corbeille

**Journal d'audit** montre qui a créé, modifié ou supprimé quelque chose, et quand. Personne ne peut le modifier. **Corbeille** permet à un administrateur de récupérer des articles, des clients, des fournisseurs et des brouillons supprimés.

## Problèmes courants

Appuyez d'abord sur **F1** : l'aide explique la page où vous êtes et peut vous la faire visiter.

| Problème | Que faire |
| --- | --- |
| Windows affiche un avertissement sur le programme d'installation | Le programme d'installation n'est pas encore signé. Continuez seulement si vous avez reçu le fichier de CodeWorks |
| Une page de ce guide n'est pas dans votre menu | Demandez à un administrateur de l'activer dans **Paramètres > Modules**. La Paie et les pages du groupe Système sont réservées aux administrateurs |
| Le stock n'a pas changé après un achat ou une vente | Le document est encore un brouillon. Ouvrez-le et cliquez sur **Comptabiliser** |
| Vous ne pouvez pas modifier une facture client ou fournisseur | Elle est déjà comptabilisée. Annulez-la, ou utilisez un avoir ou un retour |
| Vous ne pouvez pas annuler une facture | Annulez d'abord ses paiements et ses avoirs |
| Vous ne pouvez pas enregistrer ou comptabiliser à une date passée | Ce mois est clôturé. Un administrateur peut le rouvrir dans **Comptabilité** |
| Un utilisateur a oublié son mot de passe | Un administrateur le réinitialise sur la page **Utilisateurs** |
| Le seul administrateur a oublié son mot de passe | Cliquez sur **Mot de passe oublié ?** sur la page de connexion et saisissez le code de récupération. Sans code, seul un autre administrateur peut réinitialiser le mot de passe. Vérifiez sur la page **Utilisateurs** que vous avez un code |

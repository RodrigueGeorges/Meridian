# Service d'intégration : Meridian intègre et maintient

Meridian est un connecteur à deux faces. L'éditeur de caisse s'intègre une fois et reçoit tous les PSP du catalogue ; le PSP entre une fois au catalogue et atteint toutes les caisses intégrées. Dans les deux cas, **c'est Meridian qui écrit l'intégration et la maintient**.

Cible : les éditeurs de caisse des commerces et restaurants indépendants (PME), trop petits pour avoir une équipe paiement. Les plateformes d'orchestration existantes (Aevi) s'adressent aux acquéreurs, PSP et grands éditeurs qui intègrent et exploitent la plateforme eux-mêmes.

## Côté éditeur

| Étape | Qui | Outil |
|---|---|---|
| 1. Entrée | L'éditeur fournit sa documentation, ou un accès à son code sous accord de confidentialité | — |
| 2. Choix de la voie | Meridian | Intégration native (cinq appels + écran de choix du PSP) ; à défaut, interface de paiement déjà présente dans la caisse (Concert/Caisse-AP, ZVT, nexo ou interface publiée par l'éditeur) |
| 3. Écriture | Assistant de code de Meridian, branché sur le serveur MCP | `packages/mcp` (clé `mk_test_` uniquement) ; SDK dans le langage de la caisse : JavaScript, Java, C#, Swift (`sdks/`) ; écran de paiement `<meridian-checkout>` pour les caisses web (`packages/checkout-ui`) |
| 4. Tests | Meridian | Bac à sable et simulateurs (`apps/sim`), scénarios de panne, `pnpm sandbox` pour Stripe |
| 5. Livraison | Meridian → éditeur | Proposition de modification de code (pull request) avec le rapport de tests |
| 6. Validation | L'éditeur relit, accepte et met en production | Rien ne part en production sans lui |
| 7. Maintenance | Meridian | Nouveaux PSP sans développement chez l'éditeur ; évolutions d'API absorbées par les modules |

## Côté PSP

| Étape | Qui | Outil |
|---|---|---|
| 1. Entrée | Le PSP fournit sa documentation publique et un compte de test | — |
| 2. Brouillon | IA de Meridian | `pnpm module:draft` (Mistral Medium) → `packages/modules/catalog/drafts/<id>.json`, en « preview » |
| 3. Relecture | Ingénieur Meridian | Revue du module, idempotence et `lookup` obligatoires |
| 4. Conformité | Meridian | 8 scénarios de panne contre la sandbox du PSP ; le rapport conditionne la publication |
| 5. Maintenance | Meridian | Mise à jour du module quand l'API du PSP évolue |

## Règles

- Tout code écrit par l'IA est relu par un ingénieur et passe les scénarios de panne avant production.
- L'IA n'intervient jamais dans le chemin d'un paiement.
- Meridian ne voit jamais de numéro de carte complet : l'intégration reste hors du périmètre de la norme PCI DSS côté Meridian.
- La responsabilité de la mise en production reste à l'éditeur (relecture et acceptation) ; la maintenance du connecteur est à Meridian. Le contrat éditeur le précise.

## À mesurer pendant le pilote

- Jours entre la réception de la documentation et le premier paiement de test, puis le premier paiement en production.
- Heures de relecture côté éditeur.
- Jours par connecteur PSP, du brouillon à la publication.

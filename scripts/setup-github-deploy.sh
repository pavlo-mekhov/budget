#!/usr/bin/env bash
# One-time setup so .github/workflows/deploy.yml deploys without a key file (Workload Identity Federation).
# Run from the repo root, logged in as the project owner to gcloud (`gcloud auth login`), gh (`gh auth login`)
# and the Firebase CLI (`firebase login`):
#   bash scripts/setup-github-deploy.sh
# Then, once a merge has deployed keylessly (its run has no "old JSON key" warning):
#   bash scripts/setup-github-deploy.sh --retire-key
#
# Sets up (idempotently; run it again after changing a role below):
#   - a github-deployer service account with only what a deploy of hosting, Firestore rules and indexes, Storage
#     rules and the Cloud Functions needs (ROLES and DEPLOY_PERMISSIONS below), and no access to Firestore or
#     Storage data, nor to the Claude API key's value
#   - a Workload Identity pool + GitHub OIDC provider that trusts only this repo's main branch, matched by the
#     repo's immutable ID, so a renamed or recreated repo with the same name can't use it
#   - the repository variables GCP_WORKLOAD_IDENTITY_PROVIDER and GCP_SERVICE_ACCOUNT, which switch the workflow
#     from the old key to this (and on to deploying Storage rules and functions too)
#   - what CI can't grant by itself, deploying non-interactively: the Storage service agent's role to read Firestore
#     (storage.rules checks receiptReaders), the functions' access to the ANTHROPIC_API_KEY secret, and the cleanup
#     policy for old function images (without one, a non-interactive functions deploy stops)
# --retire-key deletes the FIREBASE_SERVICE_ACCOUNT secret and every key of the old github-deploy account.
set -euo pipefail

PROJECT=mekhov-budget
REGION=northamerica-northeast2
REPO=pavlo-mekhov/budget
# `gh api repos/pavlo-mekhov/budget --jq .id`. Checked below, before anything is changed.
REPO_ID=1422874050
POOL=github
PROVIDER=budget
SA=github-deployer@$PROJECT.iam.gserviceaccount.com
# The account whose JSON key is in the FIREBASE_SERVICE_ACCOUNT secret today.
OLD_SA=github-deploy@$PROJECT.iam.gserviceaccount.com
SECRET=ANTHROPIC_API_KEY

# Predefined roles, project-wide:
#   firebasehosting.admin          hosting
#   firebaserules.admin            Firestore and Storage rules
#   firebasestorage.viewer         Storage rules: firebase.json names no bucket, so the CLI looks up the default one
#                                  (firebasestorage.defaultBucket.get); it can't read or list the files
#   datastore.indexAdmin           Firestore indexes (not the data)
#   serviceusage.serviceUsageConsumer  the CLI checks the APIs it needs are on
#   cloudfunctions.admin           deploy functions; admin, not developer, because a new HTTPS or callable function
#                                  is made public (the CLI refuses to create one without cloudfunctions.functions.setIamPolicy)
#   run.viewer                     2nd-gen functions are Cloud Run services: the CLI reads their invoker policy
#   artifactregistry.reader        the CLI checks the function images' cleanup policy after a deploy
#   cloudscheduler.admin           scheduled functions (onSchedule) are Cloud Scheduler jobs the CLI creates and updates
ROLES="roles/firebasehosting.admin roles/firebaserules.admin roles/firebasestorage.viewer roles/datastore.indexAdmin roles/serviceusage.serviceUsageConsumer roles/cloudfunctions.admin roles/run.viewer roles/artifactregistry.reader roles/cloudscheduler.admin"
# A custom role for the rest, narrower than the predefined ones that hold it (run.admin, secretmanager.admin):
#   run.services.*IamPolicy        make a new function's Cloud Run service public, as the function says
#   secretmanager.secrets.get, .getIamPolicy, versions.get, .list
#                                  the CLI checks that the secrets the functions name exist and that the functions'
#                                  account can read them; it never reads a value (no versions.access)
CUSTOM_ROLE=githubDeployer
DEPLOY_PERMISSIONS=run.services.getIamPolicy,run.services.setIamPolicy,secretmanager.secrets.get,secretmanager.secrets.getIamPolicy,secretmanager.versions.get,secretmanager.versions.list

PROJECT_NUMBER=$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')
# The functions run as the default compute account (none is set in functions/src/index.ts).
RUNTIME_SA=$PROJECT_NUMBER-compute@developer.gserviceaccount.com
STORAGE_AGENT=service-$PROJECT_NUMBER@gcp-sa-firebasestorage.iam.gserviceaccount.com

if [ "${1:-}" = --retire-key ]; then
  if [ -z "$(gh variable get GCP_WORKLOAD_IDENTITY_PROVIDER --repo "$REPO" 2>/dev/null)" ]; then
    echo "Keyless deploys aren't set up yet: run this script without --retire-key first." >&2
    exit 1
  fi
  gh secret delete FIREBASE_SERVICE_ACCOUNT --repo "$REPO" 2>/dev/null && echo "secret FIREBASE_SERVICE_ACCOUNT deleted" || echo "secret FIREBASE_SERVICE_ACCOUNT already gone"
  if gcloud iam service-accounts describe "$OLD_SA" --project "$PROJECT" >/dev/null 2>&1; then
    for KEY in $(gcloud iam service-accounts keys list --iam-account="$OLD_SA" --managed-by=user --project "$PROJECT" --format='value(name.basename())'); do
      gcloud iam service-accounts keys delete "$KEY" --iam-account="$OLD_SA" --project "$PROJECT" --quiet
      echo "key $KEY of $OLD_SA deleted"
    done
    echo "$OLD_SA has no keys left. Delete the account in the console once nothing else uses it."
  fi
  exit 0
fi

if [ "$(gh api "repos/$REPO" --jq .id)" != "$REPO_ID" ]; then
  echo "$REPO's ID isn't $REPO_ID: was the repo recreated? Update REPO_ID first." >&2
  exit 1
fi

# Keyless sign-in swaps GitHub's token for a Google one (Security Token Service), then for the deploy account's
# (Service Account Credentials, often off in a Firebase project). Already-enabled APIs are left as they are.
gcloud services enable iam.googleapis.com iamcredentials.googleapis.com sts.googleapis.com \
  cloudresourcemanager.googleapis.com --project "$PROJECT"

gcloud iam service-accounts describe "$SA" --project "$PROJECT" >/dev/null 2>&1 \
  || gcloud iam service-accounts create github-deployer --display-name="GitHub Actions deploy (keyless)" --project "$PROJECT"

if gcloud iam roles describe "$CUSTOM_ROLE" --project "$PROJECT" >/dev/null 2>&1; then
  gcloud iam roles update "$CUSTOM_ROLE" --project "$PROJECT" --permissions="$DEPLOY_PERMISSIONS" --quiet >/dev/null
else
  gcloud iam roles create "$CUSTOM_ROLE" --project "$PROJECT" --title="GitHub deploy (extra)" \
    --description="What github-deployer needs beyond its predefined roles: see scripts/setup-github-deploy.sh" \
    --permissions="$DEPLOY_PERMISSIONS" --stage=GA --quiet >/dev/null
fi
echo "custom role $CUSTOM_ROLE: $DEPLOY_PERMISSIONS"

for ROLE in $ROLES "projects/$PROJECT/roles/$CUSTOM_ROLE"; do
  gcloud projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:$SA" --role="$ROLE" --condition=None --quiet >/dev/null
  echo "granted $ROLE"
done

# Deploying a function means acting as the account it runs as: only that account, not every one in the project.
gcloud iam service-accounts add-iam-policy-binding "$RUNTIME_SA" --project "$PROJECT" \
  --member="serviceAccount:$SA" --role=roles/iam.serviceAccountUser --quiet >/dev/null
echo "granted roles/iam.serviceAccountUser on $RUNTIME_SA"
# The Firebase CLI also checks actAs on the App Engine default account before any functions deploy (a check left over
# from 1st gen functions), and stops with "Missing permissions required for functions deploy" without it.
APPSPOT_SA=$PROJECT@appspot.gserviceaccount.com
if gcloud iam service-accounts describe "$APPSPOT_SA" --project "$PROJECT" >/dev/null 2>&1; then
  gcloud iam service-accounts add-iam-policy-binding "$APPSPOT_SA" --project "$PROJECT"     --member="serviceAccount:$SA" --role=roles/iam.serviceAccountUser --quiet >/dev/null
  echo "granted roles/iam.serviceAccountUser on $APPSPOT_SA"
fi

# Granted here so CI never needs to change a secret's policy (it has no setIamPolicy on secrets). Usually there
# already, from the first deploy by hand.
gcloud secrets add-iam-policy-binding "$SECRET" --project "$PROJECT" \
  --member="serviceAccount:$RUNTIME_SA" --role=roles/secretmanager.secretAccessor --quiet >/dev/null
echo "$RUNTIME_SA can read the $SECRET secret"

# storage.rules reads Firestore (receiptReaders). An interactive deploy offers to grant this; CI's can't.
gcloud projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:$STORAGE_AGENT" \
  --role=roles/firebaserules.firestoreServiceAgent --condition=None --quiet >/dev/null
echo "Storage rules can read Firestore"

gcloud iam workload-identity-pools describe "$POOL" --location=global --project "$PROJECT" >/dev/null 2>&1 \
  || gcloud iam workload-identity-pools create "$POOL" --location=global --display-name="GitHub Actions" --project "$PROJECT"

gcloud iam workload-identity-pools providers describe "$PROVIDER" --workload-identity-pool="$POOL" --location=global --project "$PROJECT" >/dev/null 2>&1 \
  || gcloud iam workload-identity-pools providers create-oidc "$PROVIDER" \
       --workload-identity-pool="$POOL" --location=global --project "$PROJECT" \
       --display-name="Budget repo" \
       --issuer-uri="https://token.actions.githubusercontent.com" \
       --attribute-mapping="google.subject=assertion.sub,attribute.repository_id=assertion.repository_id,attribute.ref=assertion.ref" \
       --attribute-condition="assertion.repository_id=='$REPO_ID' && assertion.ref=='refs/heads/main'"

gcloud iam service-accounts add-iam-policy-binding "$SA" --project "$PROJECT" \
  --role=roles/iam.workloadIdentityUser \
  --member="principalSet://iam.googleapis.com/projects/$PROJECT_NUMBER/locations/global/workloadIdentityPools/$POOL/attribute.repository_id/$REPO_ID" \
  --quiet >/dev/null
echo "GitHub (repo $REPO_ID, main branch) can deploy as $SA"

# Without a cleanup policy for the function images, a non-interactive functions deploy stops after deploying.
npx --yes firebase-tools@15.34.0 functions:artifacts:setpolicy --project "$PROJECT" --location "$REGION" --force

# Last, so the workflow switches over only once everything above is in place.
gh variable set GCP_WORKLOAD_IDENTITY_PROVIDER --repo "$REPO" \
  --body "projects/$PROJECT_NUMBER/locations/global/workloadIdentityPools/$POOL/providers/$PROVIDER"
gh variable set GCP_SERVICE_ACCOUNT --repo "$REPO" --body "$SA"
echo "Done. The next merge into main deploys keylessly, Storage rules and functions included."
echo "Once it has, run: bash scripts/setup-github-deploy.sh --retire-key"

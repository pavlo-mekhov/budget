#!/usr/bin/env bash
# One-time setup of backups for the Firestore database, which holds six years' worth of records the CRA can
# ask for (README, "Backups"). Run from the repo root, logged in to gcloud as the project owner:
#   bash scripts/enable-backups.sh
# Optional: BUDGET_AMOUNT=40 bash scripts/enable-backups.sh  (the monthly budget alert, in the billing account's
# currency; 25 by default).
#
# Sets up (idempotently; running it again changes nothing that's already in place):
#   1. Point-in-time recovery: the database as it was at any minute of the last 7 days (an import gone wrong,
#      a bad bulk edit, a buggy deploy). And delete protection, so the database itself can't be deleted by mistake.
#   2. A daily backup kept 14 weeks, the most Firestore allows: a whole-database copy to restore from after
#      something noticed late.
#   3. A monthly export of every document to a Cloud Storage bucket that won't let an export be deleted for
#      6 years (its retention policy), and deletes it after 7: the long-term copy, beyond the backups' 14 weeks.
#      The bucket is in the database's region (Toronto) and project, so Firestore's own service agent can write
#      to it with no grant. A Cloud Scheduler job starts the export on the 1st of each month as firestore-exporter,
#      an account that can only start exports and imports, and manage this one bucket: Firestore refuses an export
#      unless the account asking for it is Storage Admin on the bucket it goes to.
#   4. A longer soft delete (30 days) on the receipts bucket, so a deleted receipt file can be brought back.
#   5. A monthly budget alert on the billing account (50%, 90% and 100%), emailed to its billing admins.
#
# Costs: backups, exports and the bucket are billed by size; this database is a few MB, so cents a month.
#
# On Windows (Git Bash), gcloud goes through a .cmd file that breaks on the "(default)" database name ("was
# unexpected at this time"). Run gcloud's own Python instead, for this shell and the script:
#   gcloud() { "$CLOUDSDK/platform/bundledpython/python.exe" "$CLOUDSDK/lib/gcloud.py" "$@"; }; export -f gcloud
# with CLOUDSDK the google-cloud-sdk folder. setup-github-deploy.sh is the same.
set -euo pipefail

PROJECT=mekhov-budget
REGION=northamerica-northeast2
DATABASE='(default)'
EXPORT_BUCKET=gs://$PROJECT-firestore-exports
EXPORTER=firestore-exporter@$PROJECT.iam.gserviceaccount.com
EXPORT_JOB=firestore-monthly-export
# Six years from the end of the tax year a record is for is what the CRA asks; an export holds every year to date.
RETENTION=P2192D   # 6 years
DELETE_AFTER_DAYS=2557   # 7 years
BUDGET_NAME="Budget app monthly"
BUDGET_AMOUNT=${BUDGET_AMOUNT:-25}

gcloud services enable firestore.googleapis.com cloudscheduler.googleapis.com billingbudgets.googleapis.com --project "$PROJECT"

# 1. Point-in-time recovery (7 days), and delete protection.
gcloud firestore databases update --database="$DATABASE" --enable-pitr --delete-protection --project "$PROJECT" >/dev/null
echo "point-in-time recovery on (7 days), delete protection on"

# 2. Daily backups, kept 14 weeks. A database has at most one daily schedule.
if gcloud firestore backups schedules list --database="$DATABASE" --project "$PROJECT" --format=json | grep -q '"dailyRecurrence"'; then
  echo "daily backup schedule already there"
else
  gcloud firestore backups schedules create --database="$DATABASE" --recurrence=daily --retention=14w --project "$PROJECT" >/dev/null
  echo "daily backups on, kept 14 weeks"
fi

# 3. Monthly exports to a bucket that keeps them 6 years.
if ! gcloud storage buckets describe "$EXPORT_BUCKET" --project "$PROJECT" >/dev/null 2>&1; then
  gcloud storage buckets create "$EXPORT_BUCKET" --project "$PROJECT" --location="$REGION" \
    --default-storage-class=COLDLINE --uniform-bucket-level-access --public-access-prevention
fi
LIFECYCLE=$(mktemp)
trap 'rm -f "$LIFECYCLE"' EXIT
printf '{"rule":[{"action":{"type":"Delete"},"condition":{"age":%d}}]}' "$DELETE_AFTER_DAYS" > "$LIFECYCLE"
# Not locked: a locked retention policy can never be shortened or removed, nor the bucket deleted. Lock it in the
# console (Bucket → Protection → Lock) only once sure.
gcloud storage buckets update "$EXPORT_BUCKET" --project "$PROJECT" --retention-period="$RETENTION" --lifecycle-file="$LIFECYCLE" >/dev/null
echo "$EXPORT_BUCKET keeps each export 6 years, deletes it after 7"

gcloud iam service-accounts describe "$EXPORTER" --project "$PROJECT" >/dev/null 2>&1 \
  || gcloud iam service-accounts create firestore-exporter --display-name="Monthly Firestore export" --project "$PROJECT"
gcloud projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:$EXPORTER" \
  --role=roles/datastore.importExportAdmin --condition=None --quiet >/dev/null
# On the export bucket only. Its retention policy still keeps any export from being deleted before 6 years.
gcloud storage buckets add-iam-policy-binding "$EXPORT_BUCKET" --member="serviceAccount:$EXPORTER" \
  --role=roles/storage.admin --quiet >/dev/null
echo "firestore-exporter can start exports and write them to $EXPORT_BUCKET"

# The bucket alone as the prefix: each export goes to a folder named by its start time.
EXPORT_URI="https://firestore.googleapis.com/v1/projects/$PROJECT/databases/$DATABASE:exportDocuments"
EXPORT_BODY="{\"outputUriPrefix\":\"$EXPORT_BUCKET\"}"
if gcloud scheduler jobs describe "$EXPORT_JOB" --location="$REGION" --project "$PROJECT" >/dev/null 2>&1; then
  echo "monthly export job $EXPORT_JOB already there (to change it, delete it and run this again)"
else
  gcloud scheduler jobs create http "$EXPORT_JOB" --location="$REGION" --project "$PROJECT" \
    --schedule="0 3 1 * *" --time-zone="America/Toronto" \
    --uri="$EXPORT_URI" --http-method=POST \
    --headers="Content-Type=application/json" --message-body="$EXPORT_BODY" \
    --oauth-service-account-email="$EXPORTER" --oauth-token-scope="https://www.googleapis.com/auth/datastore" >/dev/null
  echo "monthly export on the 1st at 03:00 Toronto time ($EXPORT_JOB)"
fi

# 4. Receipt files: soft delete keeps a deleted file 30 days (the default is 7). The bucket's name depends on
#    when Storage was turned on.
for RECEIPTS in "gs://$PROJECT.firebasestorage.app" "gs://$PROJECT.appspot.com"; do
  if gcloud storage buckets describe "$RECEIPTS" --project "$PROJECT" >/dev/null 2>&1; then
    gcloud storage buckets update "$RECEIPTS" --project "$PROJECT" --soft-delete-duration=30d >/dev/null
    echo "$RECEIPTS keeps deleted files 30 days"
    break
  fi
done

# 5. Budget alert. Needs Billing Account Administrator (or Costs Manager) on the billing account.
BILLING=$(gcloud billing projects describe "$PROJECT" --format='value(billingAccountName)' | sed 's|^billingAccounts/||')
if [ -z "$BILLING" ]; then
  echo "No billing account linked to $PROJECT: skipped the budget alert." >&2
# --billing-project: the Budget API is billed to a project of the caller's choosing, gcloud's active one by default,
# which may be another project with the API off.
elif gcloud billing budgets list --billing-account="$BILLING" --billing-project="$PROJECT" --format='value(displayName)' | grep -qxF "$BUDGET_NAME"; then
  echo "budget alert \"$BUDGET_NAME\" already there"
else
  gcloud billing budgets create --billing-account="$BILLING" --billing-project="$PROJECT" --display-name="$BUDGET_NAME" \
    --budget-amount="$BUDGET_AMOUNT" --filter-projects="projects/$PROJECT" \
    --threshold-rule=percent=0.5 --threshold-rule=percent=0.9 --threshold-rule=percent=1.0 >/dev/null
  echo "budget alert \"$BUDGET_NAME\": $BUDGET_AMOUNT a month, at 50%, 90% and 100%"
fi

echo "Done. Check in a day: gcloud firestore backups list --project $PROJECT"
echo "To test the export now: gcloud scheduler jobs run $EXPORT_JOB --location=$REGION --project $PROJECT"
echo "  then, a few minutes later, a dated folder should be listed: gcloud storage ls $EXPORT_BUCKET"
echo "  if not, the job's last error (empty when the export started): gcloud scheduler jobs describe $EXPORT_JOB --location=$REGION --project $PROJECT --format='value(status)'"
echo "  and the export's own (one that started but failed): gcloud firestore operations list --project $PROJECT"

# Erk Spor reminders

Sends Erk Spor app notifications through Firebase Cloud Messaging:
- 2 hours before each group's training (days and times set in the coach page, "Grubu düzenle")
- when a membership has 5 days or less left

Runs free on GitHub Actions every 30 minutes (06:00–22:30 Istanbul).
Needs one repository secret: `FIREBASE_SA` (the Firebase service-account JSON key).
Run it by hand: Actions → "Erk Spor reminders" → Run workflow.

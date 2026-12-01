// Registers every scheduled job.
import './core-jobs.js';
import '../ledger/ingest.js';
import '../ledger/ledger.js';
import './backup.js';
import '../workflows/reddit/jobs.js';
import '../workflows/reddit/digest.js';
import '../workflows/reddit/stats.js';
import '../chief/all.js';
import './ads.js';
import '../warehouse/index.js';
import '../audit/cap.js';
import '../audit/weekly.js';

using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using MediaBrowser.Model.Logging;

namespace StrmCompanion.Jobs
{
    public class JobManager
    {
        private readonly ConcurrentDictionary<string, JobInfo> _jobs =
            new ConcurrentDictionary<string, JobInfo>();

        private readonly ConcurrentDictionary<string, CancellationTokenSource> _cancellations =
            new ConcurrentDictionary<string, CancellationTokenSource>();

        // Guards the result dictionaries on every JobInfo and _resultOrder. Scans write results from
        // several threads at once, and Dictionary is not safe for that or for reading during a write.
        private readonly object _resultsLock = new object();

        // Result ids in the order they were added, so a poll can ask for only the new ones.
        private readonly Dictionary<string, List<long>> _resultOrder = new Dictionary<string, List<long>>();

        private const int MaxFinishedJobs = 100;

        private readonly ILogger _logger;

        public JobManager(ILogger logger)
        {
            _logger = logger;
        }

        public JobInfo CreateJob(string taskId, long seriesId, string seriesName, long? seasonId = null, string seasonName = null)
        {
            var job = new JobInfo
            {
                JobId = Guid.NewGuid().ToString("N"),
                TaskId = taskId,
                SeriesInternalId = seriesId,
                SeriesName = seriesName,
                SeasonInternalId = seasonId,
                SeasonName = seasonName,
                Status = JobStatus.Queued,
                StartedAt = DateTime.UtcNow
            };
            _jobs[job.JobId] = job;
            _logger.Info("StrmCompanion: job {0} created for task '{1}', series '{2}'",
                job.JobId, taskId, seriesName);
            PruneFinishedJobs();
            return job;
        }

        private void PruneFinishedJobs()
        {
            var expired = _jobs.Values
                .Where(j => j.Status == JobStatus.Completed || j.Status == JobStatus.Failed || j.Status == JobStatus.Cancelled)
                .OrderByDescending(j => j.CompletedAt ?? j.StartedAt)
                .Skip(MaxFinishedJobs)
                .ToList();

            foreach (var job in expired)
            {
                _jobs.TryRemove(job.JobId, out _);
                _cancellations.TryRemove(job.JobId, out _);
                lock (_resultsLock)
                {
                    _resultOrder.Remove(job.JobId);
                }
            }
        }

        public CancellationToken GetCancellationToken(string jobId)
        {
            // GetOrAdd so a job cancelled before its worker starts stays cancelled when the worker asks for the token.
            return _cancellations.GetOrAdd(jobId, _ => new CancellationTokenSource()).Token;
        }

        public void UpdateProgress(string jobId, double percent, string activity)
        {
            if (_jobs.TryGetValue(jobId, out var job))
            {
                // Workers still winding down after a cancel or failure must not flip the job back to Running.
                if (job.Status == JobStatus.Cancelled || job.Status == JobStatus.Failed) return;
                job.Status = JobStatus.Running;
                job.ProgressPercent = Math.Min(100, Math.Max(0, percent));
                job.CurrentActivity = activity;
            }
        }

        // Updates the activity text without changing status (e.g. while a queued job waits).
        public void SetActivity(string jobId, string activity)
        {
            if (_jobs.TryGetValue(jobId, out var job))
                job.CurrentActivity = activity;
        }

        public void AddEpisodeResult(string jobId, long episodeId, string message)
        {
            if (!_jobs.TryGetValue(jobId, out var job)) return;

            lock (_resultsLock)
            {
                if (!job.EpisodeResults.ContainsKey(episodeId))
                {
                    if (!_resultOrder.TryGetValue(jobId, out var order))
                    {
                        order = new List<long>();
                        _resultOrder[jobId] = order;
                    }
                    order.Add(episodeId);
                }
                job.EpisodeResults[episodeId] = message;
            }
        }

        public void SetItemTitle(string jobId, long itemId, string title)
        {
            if (!_jobs.TryGetValue(jobId, out var job)) return;

            lock (_resultsLock)
            {
                job.ItemTitles[itemId] = title;
            }
        }

        // A copy that is safe to serialize while the job is still running. Holds the results added after the
        // first 'since' ones; a poll passes the ResultCount it last saw so it only downloads what is new.
        public JobInfo GetJobSnapshot(string jobId, int since = 0)
        {
            return _jobs.TryGetValue(jobId, out var job) ? CreateSnapshot(job, since) : null;
        }

        public List<JobInfo> GetJobSnapshots(string taskId, bool includeResults)
        {
            return _jobs.Values
                .Where(j => taskId == null || j.TaskId == taskId)
                .Select(j => CreateSnapshot(j, includeResults ? 0 : int.MaxValue))
                .ToList();
        }

        private JobInfo CreateSnapshot(JobInfo job, int since)
        {
            var copy = new JobInfo
            {
                JobId = job.JobId,
                TaskId = job.TaskId,
                IsAutoScan = job.IsAutoScan,
                SeriesName = job.SeriesName,
                SeriesInternalId = job.SeriesInternalId,
                SeasonName = job.SeasonName,
                SeasonInternalId = job.SeasonInternalId,
                Status = job.Status,
                ProgressPercent = job.ProgressPercent,
                CurrentActivity = job.CurrentActivity,
                StartedAt = job.StartedAt,
                CompletedAt = job.CompletedAt,
                ErrorMessage = job.ErrorMessage
            };

            lock (_resultsLock)
            {
                copy.ResultCount = job.EpisodeResults.Count;

                if (_resultOrder.TryGetValue(job.JobId, out var order))
                {
                    for (var i = Math.Max(since, 0); i < order.Count; i++)
                    {
                        var id = order[i];
                        copy.EpisodeResults[id] = job.EpisodeResults[id];
                        if (job.ItemTitles.TryGetValue(id, out var title))
                            copy.ItemTitles[id] = title;
                    }
                }
            }

            return copy;
        }

        public void CompleteJob(string jobId)
        {
            if (_jobs.TryGetValue(jobId, out var job))
            {
                job.Status = JobStatus.Completed;
                job.ProgressPercent = 100;
                job.CurrentActivity = "Done";
                job.CompletedAt = DateTime.UtcNow;
                _logger.Info("StrmCompanion: job {0} completed", jobId);
            }
            _cancellations.TryRemove(jobId, out _);
        }

        public void FailJob(string jobId, string errorMessage)
        {
            if (_jobs.TryGetValue(jobId, out var job))
            {
                job.Status = JobStatus.Failed;
                job.ErrorMessage = errorMessage;
                job.CompletedAt = DateTime.UtcNow;
                _logger.Error("StrmCompanion: job {0} failed: {1}", jobId, errorMessage);
            }
            _cancellations.TryRemove(jobId, out _);
        }

        public void CancelJob(string jobId)
        {
            if (_cancellations.TryGetValue(jobId, out var cts))
            {
                cts.Cancel();
                _logger.Info("StrmCompanion: job {0} cancelled", jobId);
            }
            if (_jobs.TryGetValue(jobId, out var job))
            {
                job.Status = JobStatus.Cancelled;
                job.CompletedAt = DateTime.UtcNow;
            }
        }

        public void CancelAll()
        {
            foreach (var cts in _cancellations.Values)
            {
                try { cts.Cancel(); } catch { }
            }
        }

        public JobInfo GetJob(string jobId) =>
            _jobs.TryGetValue(jobId, out var job) ? job : null;

        public IEnumerable<JobInfo> GetAllJobs() => _jobs.Values;
    }
}

using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;
using StrmCompanion.Jobs;
using Xunit;

namespace StrmCompanion.Tests
{
    public class JobManagerTests
    {
        private readonly JobManager _jobs = new JobManager(NoOpLogger.Create());

        private JobInfo NewJob(string taskId = "media-info") => _jobs.CreateJob(taskId, 0, "job", null, null);

        [Fact]
        public void Early_cancel_reaches_a_worker_that_asks_for_the_token_later()
        {
            var job = NewJob();
            _jobs.GetCancellationToken(job.JobId);
            _jobs.CancelJob(job.JobId);
            Assert.True(_jobs.GetCancellationToken(job.JobId).IsCancellationRequested);
        }

        [Fact]
        public void Late_progress_does_not_revive_a_finished_job()
        {
            var cancelled = NewJob();
            _jobs.CancelJob(cancelled.JobId);
            _jobs.UpdateProgress(cancelled.JobId, 50, "late");
            Assert.Equal(JobStatus.Cancelled, cancelled.Status);

            var failed = NewJob();
            _jobs.FailJob(failed.JobId, "stopped");
            _jobs.UpdateProgress(failed.JobId, 50, "late");
            Assert.Equal(JobStatus.Failed, failed.Status);
        }

        [Fact]
        public void Activity_text_keeps_a_job_queued_until_progress_starts_it()
        {
            var job = NewJob();
            _jobs.SetActivity(job.JobId, "Waiting");
            Assert.Equal(JobStatus.Queued, job.Status);
            _jobs.UpdateProgress(job.JobId, 10, "Scanning");
            Assert.Equal(JobStatus.Running, job.Status);
        }

        [Fact]
        public void Snapshot_returns_only_results_after_since()
        {
            var job = NewJob();
            for (long id = 1; id <= 5; id++)
            {
                _jobs.AddEpisodeResult(job.JobId, id, "result " + id);
                _jobs.SetItemTitle(job.JobId, id, "title " + id);
            }

            var snapshot = _jobs.GetJobSnapshot(job.JobId, 3);

            Assert.Equal(5, snapshot.ResultCount);
            Assert.Equal(new long[] { 4, 5 }, snapshot.EpisodeResults.Keys.OrderBy(k => k));
            Assert.Equal("title 4", snapshot.ItemTitles[4]);
            Assert.Equal(2, snapshot.ItemTitles.Count);
        }

        [Fact]
        public void Snapshot_past_the_end_and_list_without_results_are_empty_but_count_is_kept()
        {
            var job = NewJob();
            _jobs.AddEpisodeResult(job.JobId, 1, "a");

            Assert.Empty(_jobs.GetJobSnapshot(job.JobId, 99).EpisodeResults);

            var listed = _jobs.GetJobSnapshots("media-info", includeResults: false).Single();
            Assert.Empty(listed.EpisodeResults);
            Assert.Equal(1, listed.ResultCount);
        }

        [Fact]
        public void Updating_a_result_does_not_add_it_twice()
        {
            var job = NewJob();
            _jobs.AddEpisodeResult(job.JobId, 1, "first");
            _jobs.AddEpisodeResult(job.JobId, 1, "second");

            var snapshot = _jobs.GetJobSnapshot(job.JobId);
            Assert.Equal(1, snapshot.ResultCount);
            Assert.Equal("second", snapshot.EpisodeResults[1]);
        }

        [Fact]
        public async Task Concurrent_writes_and_snapshots_are_safe()
        {
            var job = NewJob();
            var writers = Enumerable.Range(0, 4).Select(w => Task.Run(() =>
            {
                for (var i = 0; i < 5000; i++)
                {
                    var id = (long)(w * 100000 + i);
                    _jobs.AddEpisodeResult(job.JobId, id, "r");
                    _jobs.SetItemTitle(job.JobId, id, "t");
                }
            })).ToList();

            var readers = Enumerable.Range(0, 2).Select(_ => Task.Run(() =>
            {
                for (var i = 0; i < 500; i++)
                    _jobs.GetJobSnapshot(job.JobId);
            })).ToList();

            await Task.WhenAll(writers.Concat(readers));

            Assert.Equal(20000, _jobs.GetJobSnapshot(job.JobId).ResultCount);
        }

        [Fact]
        public void Old_finished_jobs_are_removed_but_active_ones_stay()
        {
            var active = NewJob();
            _jobs.UpdateProgress(active.JobId, 1, "running");

            var finished = new List<JobInfo>();
            for (var i = 0; i < 150; i++)
            {
                var job = NewJob();
                _jobs.CompleteJob(job.JobId);
                finished.Add(job);
            }
            NewJob();

            Assert.NotNull(_jobs.GetJob(active.JobId));
            Assert.True(finished.Count(j => _jobs.GetJob(j.JobId) != null) <= 100);
            Assert.NotNull(_jobs.GetJob(finished.Last().JobId));
        }
    }
}

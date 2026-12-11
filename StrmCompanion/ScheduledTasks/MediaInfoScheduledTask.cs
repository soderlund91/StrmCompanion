using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Linq;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Entities.TV;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Model.IO;
using MediaBrowser.Model.Logging;
using MediaBrowser.Model.Providers;
using MediaBrowser.Model.Tasks;
using StrmCompanion.Jobs;

namespace StrmCompanion.ScheduledTasks
{
    public class MediaInfoScheduledTask : IScheduledTask, IConfigurableScheduledTask
    {
        private readonly ILibraryManager _libraryManager;
        private readonly IProviderManager _providerManager;
        private readonly IFileSystem _fileSystem;
        private readonly ILogger _logger;

        public static bool IsRunning { get; private set; }
        private static string _pendingJobId;
        public static void SetPendingJobId(string jobId) => _pendingJobId = jobId;

        // Items queued or being probed by any scan, so the full scan and auto-scan never probe the same item twice.
        // Static because Emby creates its own instance of this task alongside the one in PluginEntryPoint.
        private static readonly ConcurrentDictionary<long, byte> _inFlight = new ConcurrentDictionary<long, byte>();
        public static bool IsInFlight(long itemId) => _inFlight.ContainsKey(itemId);

        // All auto-scan items that overlap share one job, so adding many files doesn't create one job per file.
        private sealed class AutoScanBatch
        {
            public JobInfo Job;
            public CancellationToken Token;
            public int Total;
            public int Done;
            public int Pending;
        }

        private static readonly object AutoScanLock = new object();
        private static AutoScanBatch _autoScanBatch;

        // Punctuation right after a URL, like the colon in "Failed to open <url>: 403", stays in the text.
        private static readonly Regex UrlPattern =
            new Regex(@"\b[a-zA-Z][a-zA-Z0-9+.\-]*://[^\s""'<>]*[^\s""'<>.,;:!?)\]]", RegexOptions.Compiled);

        public MediaInfoScheduledTask(
            ILibraryManager libraryManager,
            IProviderManager providerManager,
            IFileSystem fileSystem,
            ILogManager logManager)
        {
            _libraryManager = libraryManager;
            _providerManager = providerManager;
            _fileSystem = fileSystem;
            _logger = logManager.GetLogger(nameof(MediaInfoScheduledTask));
        }

        public string Name => "Extract Media Info";
        public string Description => "Scans .strm files and writes media stream info (resolution, codec, audio, subtitles) to the Emby database.";
        public string Category => "StrmCompanion";
        public string Key => "StrmCompanionMediaInfoExtract";

        public bool IsHidden => false;
        public bool IsEnabled => true;
        public bool IsLogged => true;

        public IEnumerable<TaskTriggerInfo> GetDefaultTriggers()
        {
            yield return new TaskTriggerInfo
            {
                Type = "DailyTrigger",
                TimeOfDayTicks = TimeSpan.FromHours(3).Ticks
            };
        }

        // Stream URLs often hold account credentials, so they never go into anything a user or a log can see.
        internal static string MaskUrls(string text) =>
            string.IsNullOrEmpty(text) ? text : UrlPattern.Replace(text, "<url>");

        public async Task Execute(CancellationToken cancellationToken, IProgress<double> progress)
        {
            if (IsRunning)
            {
                _logger.Info("StrmCompanion MediaInfo: already running, skipping");

                // A job started while the previous scan was still stopping must not stay stuck as Queued.
                var skippedJobId = Interlocked.Exchange(ref _pendingJobId, null);
                if (skippedJobId != null)
                    PluginEntryPoint.JobManager?.FailJob(skippedJobId, "The previous scan was still stopping. Start the scan again.");

                progress.Report(100);
                return;
            }

            IsRunning = true;
            _logger.Info("StrmCompanion MediaInfo: task starting");

            var jobManager = PluginEntryPoint.JobManager;
            var pendingId  = Interlocked.Exchange(ref _pendingJobId, null);
            var job = (pendingId != null ? jobManager?.GetJob(pendingId) : null)
                      ?? jobManager?.CreateJob("media-info", 0, "Media Info Scan", null, null);

            // Stops on either Emby's task cancel or the job's cancel button.
            var jobToken = job != null ? jobManager.GetCancellationToken(job.JobId) : CancellationToken.None;
            using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, jobToken);
            var scanToken = linkedCts.Token;
            var claimedIds = new List<long>();

            try
            {
                scanToken.ThrowIfCancellationRequested();

                var config = Plugin.Instance.Configuration;
                progress.Report(0);
                jobManager?.UpdateProgress(job?.JobId, 0, "Querying library...");

                // Drop entries for items that are gone or got their media info some other way, e.g. on playback.
                PluginEntryPoint.MediaInfoFailures?.RemoveWhere(id =>
                {
                    var failedItem = _libraryManager.GetItemById(id);
                    return failedItem == null || ItemHasMediaInfo(failedItem);
                });

                var items = new List<BaseItem>();
                foreach (var pending in QueryPendingItems(config))
                {
                    if (!_inFlight.TryAdd(pending.InternalId, 0)) continue;
                    claimedIds.Add(pending.InternalId);
                    items.Add(pending);
                }
                int total = items.Count;

                if (total == 0)
                {
                    _logger.Info("StrmCompanion MediaInfo: no items to scan");
                    progress.Report(100);
                    jobManager?.UpdateProgress(job?.JobId, 100, "No new items to scan");
                    jobManager?.CompleteJob(job?.JobId);
                    return;
                }

                jobManager?.UpdateProgress(job?.JobId, 0, $"Found {total} item(s) to scan");
                _logger.Info("StrmCompanion MediaInfo: found {0} items to scan", total);

                int processed = 0;

                var tasks = items.Select(item => Task.Run(async () =>
                {
                    IDisposable slot;
                    try
                    {
                        slot = await MediaInfoProbeLimiter.AcquireAsync(scanToken).ConfigureAwait(false);
                    }
                    catch
                    {
                        return;
                    }

                    try
                    {
                        scanToken.ThrowIfCancellationRequested();
                        await ScanItemCoreAsync(item, job, scanToken).ConfigureAwait(false);
                    }
                    // Only a real cancel stops the scan; a probe timing out is a failure for that item alone.
                    catch (OperationCanceledException) when (scanToken.IsCancellationRequested) { throw; }
                    catch (Exception ex)
                    {
                        var message = MaskUrls(ex.Message);
                        _logger.Warn("StrmCompanion: scan failed for '{0}': {1}", item.Name, message);
                        jobManager?.AddEpisodeResult(job?.JobId, item.InternalId, "Error: " + message);
                    }
                    finally
                    {
                        slot.Dispose();
                        // Released per item so the stats stop counting it as queued as soon as it is done.
                        _inFlight.TryRemove(item.InternalId, out _);
                        int current = Interlocked.Increment(ref processed);
                        double pct = (double)current / total * 100.0;
                        progress.Report(pct);
                        jobManager?.UpdateProgress(job?.JobId, pct, $"Scanned {current}/{total}");
                        _logger.Info("StrmCompanion MediaInfo: progress {0}/{1} - {2}", current, total, item.Path);
                    }
                }, scanToken)).ToList();

                await Task.WhenAll(tasks).ConfigureAwait(false);

                // Tasks cancelled while waiting for a slot return normally, so WhenAll alone can miss a cancel.
                scanToken.ThrowIfCancellationRequested();

                progress.Report(100);
                jobManager?.CompleteJob(job?.JobId);
                _logger.Info("StrmCompanion MediaInfo: task complete, {0} item(s) processed", total);
            }
            catch (OperationCanceledException)
            {
                _logger.Info("StrmCompanion MediaInfo: task cancelled");
                jobManager?.CancelJob(job?.JobId);
                progress.Report(100);
            }
            catch (Exception ex)
            {
                _logger.Error("StrmCompanion MediaInfo: task failed: {0}", MaskUrls(ex.Message));
                jobManager?.FailJob(job?.JobId, MaskUrls(ex.Message));
                progress.Report(100);
            }
            finally
            {
                // Items a cancelled scan never got to.
                foreach (var id in claimedIds)
                    _inFlight.TryRemove(id, out _);
                PluginEntryPoint.MediaInfoFailures?.Flush();
                IsRunning = false;
            }
        }

        public string StartSingleItemScan(long itemId, CancellationToken cancellationToken)
        {
            var item = _libraryManager.GetItemById(itemId);
            if (item == null) return null;

            if (!_inFlight.TryAdd(item.InternalId, 0))
            {
                _logger.Debug("StrmCompanion: '{0}' is already queued for a scan, skipping auto-scan", item.Name);
                return null;
            }

            var jobManager = PluginEntryPoint.JobManager;
            AutoScanBatch batch;
            lock (AutoScanLock)
            {
                batch = _autoScanBatch;
                if (batch == null || batch.Token.IsCancellationRequested)
                {
                    var job = jobManager.CreateJob("media-info", 0, "Auto-scan", null, null);
                    job.IsAutoScan = true;
                    batch = new AutoScanBatch { Job = job, Token = jobManager.GetCancellationToken(job.JobId) };
                    _autoScanBatch = batch;
                }
                batch.Total++;
                batch.Pending++;
            }

            // The token is deliberately not passed to Task.Run: the item must always run to release itself and end the job.
            Task.Run(() => RunAutoScanItemAsync(batch, item));
            return batch.Job.JobId;
        }

        private async Task RunAutoScanItemAsync(AutoScanBatch batch, BaseItem item)
        {
            var jobManager = PluginEntryPoint.JobManager;
            var job = batch.Job;
            var token = batch.Token;
            try
            {
                jobManager.SetActivity(job.JobId, "Waiting for a free scan slot...");
                using (await MediaInfoProbeLimiter.AcquireAsync(token).ConfigureAwait(false))
                {
                    token.ThrowIfCancellationRequested();
                    await ScanItemCoreAsync(item, job, token).ConfigureAwait(false);
                }
            }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { }
            catch (Exception ex)
            {
                var message = MaskUrls(ex.Message);
                _logger.Warn("StrmCompanion: auto-scan failed for '{0}': {1}", item.Name, message);
                jobManager.AddEpisodeResult(job.JobId, item.InternalId, "Error: " + message);
            }
            finally
            {
                _inFlight.TryRemove(item.InternalId, out _);
                FinishAutoScanItem(batch);
            }
        }

        private static void FinishAutoScanItem(AutoScanBatch batch)
        {
            var jobManager = PluginEntryPoint.JobManager;
            int done, total;
            bool finished;
            lock (AutoScanLock)
            {
                done = ++batch.Done;
                total = batch.Total;
                finished = --batch.Pending == 0;
                if (finished && ReferenceEquals(_autoScanBatch, batch))
                    _autoScanBatch = null;
            }

            if (!finished)
                jobManager.UpdateProgress(batch.Job.JobId, (double)done / total * 100.0, $"Scanned {done}/{total}");
            else if (batch.Token.IsCancellationRequested)
                jobManager.CancelJob(batch.Job.JobId);
            else
                jobManager.CompleteJob(batch.Job.JobId);
        }

        private async Task ScanItemCoreAsync(BaseItem item, JobInfo job, CancellationToken token)
        {
            var libraryOptions = _libraryManager.GetLibraryOptions(item);
            var refreshOptions = new MetadataRefreshOptions(new DirectoryService(_logger, _fileSystem))
            {
                EnableRemoteContentProbe       = true,
                // Must stay false: Emby then runs every remote metadata provider and overwrites unlocked fields,
                // even in ValidationOnly mode (verified by decompiling Emby 4.10.1 MetadataService).
                ReplaceAllMetadata             = false,
                MetadataRefreshMode            = MetadataRefreshMode.ValidationOnly,
                ImageRefreshMode               = MetadataRefreshMode.ValidationOnly,
                EnableThumbnailImageExtraction = false,
                ReplaceAllImages               = false
            };
            var failures = PluginEntryPoint.MediaInfoFailures;

            // Without ReplaceAllMetadata, Emby only probes an item whose file looks changed. Clearing the date on this
            // in-memory item makes it look changed, and the prober itself sets the real file date again.
            var originalDateModified = item.DateModified;
            item.DateModified = default(DateTimeOffset);
            try
            {
                await _providerManager
                    .RefreshSingleItem(item, refreshOptions, new BaseItem[0], libraryOptions, token)
                    .ConfigureAwait(false);
            }
            catch (Exception ex) when (!token.IsCancellationRequested)
            {
                failures?.RecordFailure(item.InternalId, MaskUrls(ex.Message), DateTime.UtcNow);
                throw;
            }
            finally
            {
                // Still cleared means the prober didn't run, so the date must not be left wrong.
                if (item.DateModified == default(DateTimeOffset))
                    item.DateModified = originalDateModified;
            }

            // A cancelled refresh may return normally without probing, which must not count as a failure.
            token.ThrowIfCancellationRequested();

            var refreshed = _libraryManager.GetItemById(item.Id);
            if (refreshed != null)
            {
                if (ItemHasMediaInfo(refreshed))
                    failures?.Clear(item.InternalId);
                else
                    failures?.RecordFailure(item.InternalId, "No video stream found", DateTime.UtcNow);
            }

            var refreshedStreams = refreshed?.GetMediaStreams();
            var summary = BuildMediaSummary(refreshed, refreshedStreams);

            var displayName = GetItemDisplayName(item);
            _logger.Info("StrmCompanion: scanned '{0}' — {1}", displayName, summary);
            if (job != null)
            {
                var jobMgr = PluginEntryPoint.JobManager;
                jobMgr?.AddEpisodeResult(job.JobId, item.InternalId, summary);
                jobMgr?.SetItemTitle(job.JobId, item.InternalId, displayName);
            }
        }

        private string BuildMediaSummary(BaseItem item, System.Collections.Generic.List<MediaBrowser.Model.Entities.MediaStream> streams)
        {
            if (streams == null || streams.Count == 0)
                return "No media info found";

            var parts = new System.Collections.Generic.List<string>();

            var video = streams.FirstOrDefault(s => s.Type == MediaBrowser.Model.Entities.MediaStreamType.Video);
            if (video != null)
            {
                var res    = (item?.Width ?? 0) > 0 ? $"{item.Width}x{item.Height}" : null;
                var codec  = !string.IsNullOrEmpty(video.Codec) ? video.Codec.ToUpperInvariant() : null;
                var vParts = new[] { res, codec }.Where(x => x != null);
                parts.Add("Video: " + string.Join(" ", vParts));
            }

            var audioStreams = streams.Where(s => s.Type == MediaBrowser.Model.Entities.MediaStreamType.Audio).ToList();
            if (audioStreams.Count > 0)
            {
                var a        = audioStreams[0];
                var codec    = !string.IsNullOrEmpty(a.Codec) ? a.Codec.ToUpperInvariant() : null;
                var channels = a.Channels.HasValue ? $"{a.Channels}ch" : null;
                var aParts   = new[] { codec, channels }.Where(x => x != null);
                parts.Add("Audio: " + string.Join(" ", aParts));
            }

            var subs = streams.Where(s => s.Type == MediaBrowser.Model.Entities.MediaStreamType.Subtitle).ToList();
            if (subs.Count > 0)
            {
                var uniqueLangs = subs.Select(s => s.Language).Where(l => !string.IsNullOrEmpty(l)).Distinct().Count();
                var subLabel    = uniqueLangs > 0 ? $"Subtitles: {uniqueLangs} language{(uniqueLangs != 1 ? "s" : "")}" : "Subtitles";
                parts.Add(subLabel);
            }

            return parts.Count > 0 ? string.Join(" | ", parts) : "No media info found";
        }

        internal string GetItemDisplayName(BaseItem item)
        {
            var episode = item as Episode;
            if (episode != null && episode.IndexNumber.HasValue)
            {
                // Use the episode's own series reference: the parent of the parent folder is not the
                // series when episodes have no season folder or series are grouped in folders like "K".
                var seriesName = episode.Series?.Name;
                if (string.IsNullOrEmpty(seriesName)) seriesName = episode.SeriesName;
                if (string.IsNullOrEmpty(seriesName)) seriesName = "?";
                var s = episode.ParentIndexNumber.HasValue ? episode.ParentIndexNumber.Value.ToString("D2") : "??";
                var e = episode.IndexNumber.Value.ToString("D2");
                return $"{seriesName} S{s}E{e} - {episode.Name}";
            }
            return item.Name;
        }

        internal bool ItemHasMediaInfo(BaseItem item)
        {
            var streams = item.GetMediaStreams();
            if (streams.Count == 0) return false;
            var typeName = item.GetType().Name;
            if (typeName == "Movie" || typeName == "Episode")
                return streams.Any(s => s.Type == MediaBrowser.Model.Entities.MediaStreamType.Video);
            return true;
        }

        private List<BaseItem> QueryPendingItems(PluginConfiguration config)
        {
            var query = new InternalItemsQuery
            {
                IncludeItemTypes = new[] { "Movie", "Episode" },
                IsVirtualItem = false
            };
            if (!ApplyLibraryScope(query, config))
            {
                _logger.Info("StrmCompanion MediaInfo: no libraries selected, nothing to scan");
                return new List<BaseItem>();
            }

            var missing = _libraryManager.GetItemList(query)
                .Where(i => i.Path != null && i.Path.EndsWith(".strm", StringComparison.OrdinalIgnoreCase))
                .Where(i => !ItemHasMediaInfo(i))
                .ToList();

            var failures = PluginEntryPoint.MediaInfoFailures;
            if (failures == null || !config.MediaInfoRetryDelayEnabled) return missing;

            var now = DateTime.UtcNow;
            var due = missing.Where(i => failures.IsRetryDue(i.InternalId, now)).ToList();
            if (due.Count < missing.Count)
                _logger.Info("StrmCompanion MediaInfo: skipping {0} failed item(s) until their retry is due", missing.Count - due.Count);
            return due;
        }

        // Restricts a query to the configured libraries. Returns false when no libraries are selected,
        // in which case nothing is in scope and the query must not be run.
        public static bool ApplyLibraryScope(InternalItemsQuery query, PluginConfiguration config)
        {
            if (config.MediaInfoAllLibraries) return true;

            var libraryIds = ParseLibraryIds(config.MediaInfoLibraryIds);
            if (libraryIds.Length == 0) return false;

            query.AncestorIds = libraryIds;
            return true;
        }

        public static long[] ParseLibraryIds(string ids)
        {
            if (string.IsNullOrWhiteSpace(ids)) return new long[0];
            return ids.Split(',')
                .Select(s => s.Trim())
                .Where(s => !string.IsNullOrEmpty(s))
                .Select(s => long.TryParse(s, out var id) ? id : 0L)
                .Where(id => id > 0)
                .ToArray();
        }
    }
}

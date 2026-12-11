using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Entities.Movies;
using MediaBrowser.Controller.Entities.TV;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Model.IO;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.Logging;
using MediaBrowser.Model.Providers;
using MediaBrowser.Model.Querying;
using StrmCompanion.Jobs;
using StrmCompanion.ScheduledTasks;

namespace StrmCompanion.MergeVersion
{
    public class MergeVersionService
    {
        private static readonly string[] ProviderKeys = { "Tmdb", "Imdb", "Tvdb" };

        private readonly ILibraryManager _libraryManager;
        private readonly IProviderManager _providerManager;
        private readonly IFileSystem _fileSystem;
        private readonly JobManager _jobManager;
        private readonly ILogger _logger;

        private readonly object _startLock = new object();
        private string _globalJobId;

        // Series refreshed by the series phase, with the PresentationUniqueKey they had after the refresh.
        // A refresh that did not resolve a problem will not resolve it the next time either, so a series
        // is only refreshed again once its key has changed (or after a server restart).
        // Only accessed by the series phase, which runs under VersionJobLock.
        private readonly Dictionary<long, string> _refreshedSeriesKeys = new Dictionary<long, string>();

        public MergeVersionService(
            ILibraryManager libraryManager,
            IProviderManager providerManager,
            IFileSystem fileSystem,
            JobManager jobManager,
            ILogManager logManager)
        {
            _libraryManager = libraryManager;
            _providerManager = providerManager;
            _fileSystem = fileSystem;
            _jobManager = jobManager;
            _logger = logManager.GetLogger(nameof(MergeVersionService));
        }

        // Id of the latest global merge while it is queued or running, otherwise null.
        public string ActiveGlobalJobId
        {
            get
            {
                var job = GetGlobalJob();
                return job != null && (job.Status == JobStatus.Queued || job.Status == JobStatus.Running)
                    ? job.JobId : null;
            }
        }

        private JobInfo GetGlobalJob() =>
            _globalJobId != null ? _jobManager.GetJob(_globalJobId) : null;

        // A global merge that is still waiting for the lock has not collected its groups yet,
        // so it will cover everything a new trigger would.
        private JobInfo GetQueuedGlobalJob()
        {
            var job = GetGlobalJob();
            return job != null && job.Status == JobStatus.Queued ? job : null;
        }

        // Creates a queued global job for the API; it is started later by the scheduled task.
        // Registering it now lets other triggers reuse it instead of queuing a second global merge.
        public JobInfo CreateGlobalJob()
        {
            lock (_startLock)
            {
                var job = _jobManager.CreateJob("merge-version", 0, "Merge Version", null, null);
                _globalJobId = job.JobId;
                return job;
            }
        }

        public string StartMerge(CollectionFolder currentScanLibrary, CancellationToken externalCt, string existingJobId = null)
        {
            lock (_startLock)
            {
                // An explicit job id comes from the API and the UI is polling it, so it always runs.
                var queued = GetQueuedGlobalJob();
                if (existingJobId == null && currentScanLibrary == null && queued != null)
                {
                    _logger.Info("StrmCompanion MergeVersion: reusing queued global merge job {0}", queued.JobId);
                    return queued.JobId;
                }

                var job = (existingJobId != null ? _jobManager?.GetJob(existingJobId) : null)
                          ?? _jobManager.CreateJob("merge-version", 0, "Merge Version", null, null);
                if (currentScanLibrary == null)
                    _globalJobId = job.JobId;
                var token = _jobManager.GetCancellationToken(job.JobId);
                Task.Run(() => RunAsync(job, currentScanLibrary, token), token);
                return job.JobId;
            }
        }

        public string StartMergeForLibrary(CollectionFolder library, bool isEpisode, CancellationToken externalCt)
        {
            lock (_startLock)
            {
                var queued = GetQueuedGlobalJob();
                if (queued != null)
                {
                    _logger.Info("StrmCompanion MergeVersion auto-detect: '{0}' covered by queued global merge job {1}",
                        library.Name, queued.JobId);
                    return queued.JobId;
                }

                var job = _jobManager.CreateJob("merge-version", 0, "Merge Version (auto-detect)", null, null);
                var token = _jobManager.GetCancellationToken(job.JobId);
                Task.Run(() => RunLibraryMergeAsync(job, library, isEpisode, token), token);
                return job.JobId;
            }
        }

        private Task RunLibraryMergeAsync(JobInfo job, CollectionFolder library, bool isEpisode, CancellationToken ct)
        {
            try
            {
                using (VersionJobLock.Acquire(_jobManager, job.JobId, ct))
                {
                    var parents = new[] { library.InternalId };
                    if (isEpisode)
                    {
                        _logger.Info("StrmCompanion MergeVersion auto-detect: merging episodes in '{0}'", library.Name);
                        ExecuteMergeEpisodes(parents, job, ct);
                    }
                    else
                    {
                        _logger.Info("StrmCompanion MergeVersion auto-detect: merging movies in '{0}'", library.Name);
                        ExecuteMergeMovies(parents, job, ct);
                    }
                    _jobManager.CompleteJob(job.JobId);
                }
            }
            catch (OperationCanceledException)
            {
                _jobManager.CancelJob(job.JobId);
            }
            catch (Exception ex)
            {
                _logger.Error("StrmCompanion MergeVersion auto-detect: job {0} failed: {1}", job.JobId, ex.Message);
                _jobManager.FailJob(job.JobId, ex.Message);
            }
            return Task.CompletedTask;
        }

        private async Task RunAsync(JobInfo job, CollectionFolder currentScanLibrary, CancellationToken ct)
        {
            try
            {
                using (VersionJobLock.Acquire(_jobManager, job.JobId, ct))
                {
                    await RunPhasesAsync(job, currentScanLibrary, ct).ConfigureAwait(false);
                }
            }
            catch (OperationCanceledException)
            {
                _logger.Info("StrmCompanion MergeVersion: job {0} cancelled", job.JobId);
                _jobManager.CancelJob(job.JobId);
            }
            catch (Exception ex)
            {
                _logger.Error("StrmCompanion MergeVersion: job {0} failed: {1}", job.JobId, ex.Message);
                _jobManager.FailJob(job.JobId, ex.Message);
            }
        }

        private async Task RunPhasesAsync(JobInfo job, CollectionFolder currentScanLibrary, CancellationToken ct)
        {
            var cfg = Plugin.Instance.Configuration;

            // Phase 1: Series (if enabled)
            if (cfg.MergeSeriesScope != "Disabled")
            {
                _jobManager.UpdateProgress(job.JobId, 0, "Processing series...");
                _logger.Info("StrmCompanion MergeVersion: series scope = {0}", cfg.MergeSeriesScope);

                var tvLibraries = PrepareMergeSeries();
                foreach (var lib in tvLibraries)
                {
                    ct.ThrowIfCancellationRequested();
                    var parents = new[] { lib.InternalId };

                    int alreadyGrouped;
                    var ungrouped = FindUngroupedDuplicateSeries(parents, out alreadyGrouped);
                    var duplicateRefreshed = await RefreshSeriesIfChangedAsync(ungrouped, ct).ConfigureAwait(false);
                    _logger.Info("StrmCompanion MergeVersion: '{0}': {1} duplicate series group(s) already grouped, " +
                                 "{2} series not grouped, refreshed {3} (others unchanged since their last refresh)",
                        lib.Name, alreadyGrouped, ungrouped.Count, duplicateRefreshed);

                    var inconsistent = FindInconsistentSeries(parents);
                    var inconsistentRefreshed = await RefreshSeriesIfChangedAsync(inconsistent, ct).ConfigureAwait(false);
                    _logger.Info("StrmCompanion MergeVersion: '{0}': {1} inconsistent series, refreshed {2} " +
                                 "(others unchanged since their last refresh)",
                        lib.Name, inconsistent.Count, inconsistentRefreshed);
                }

                // Merge episode alternate versions in all TV libraries
                var allTvLibs = GetAllTvLibraries();
                _logger.Info("StrmCompanion MergeVersion: merging episode versions across {0} TV library(s)", allTvLibs.Count);
                foreach (var lib in allTvLibs)
                {
                    ct.ThrowIfCancellationRequested();
                    ExecuteMergeEpisodes(new[] { lib.InternalId }, job, ct);
                }
            }

            // Phase 2: Movies (if enabled)
            if (cfg.MergeMoviesScope == "Disabled")
            {
                _logger.Info("StrmCompanion MergeVersion: movies merge disabled, skipping movies");
                _jobManager.UpdateProgress(job.JobId, 100,
                    cfg.MergeSeriesScope == "Disabled" ? "Movies and series merge are disabled" : "Movies merge disabled");
                _jobManager.CompleteJob(job.JobId);
                return;
            }

            _jobManager.UpdateProgress(job.JobId, 5, "Processing movies...");
            _logger.Info("StrmCompanion MergeVersion: movies scope = {0}", Plugin.Instance.Configuration.MergeMoviesScope);

            var movieGroups = PrepareMergeMovies(currentScanLibrary);
            int total = movieGroups.Length;
            int processed = 0;

            if (total == 0)
            {
                _jobManager.UpdateProgress(job.JobId, 100, "No movie libraries found");
                _jobManager.CompleteJob(job.JobId);
                return;
            }

            foreach (var parents in movieGroups)
            {
                ct.ThrowIfCancellationRequested();
                ExecuteMergeMovies(parents, job, ct);
                processed++;
                _jobManager.UpdateProgress(job.JobId,
                    5 + (double)processed / total * 95.0,
                    $"Processed {processed}/{total} library group(s)");
            }

            _jobManager.CompleteJob(job.JobId);
            _logger.Info("StrmCompanion MergeVersion: complete");
        }

        private List<CollectionFolder> PrepareMergeSeries()
        {
            var result = _libraryManager.QueryItems(new InternalItemsQuery
            {
                IncludeItemTypes = new[] { "CollectionFolder" }
            });

            var tvLibraries = new List<CollectionFolder>();
            foreach (var item in result.Items)
            {
                var cf = item as CollectionFolder;
                if (cf == null) continue;
                var icf = item as ICollectionFolder;
                if (icf == null || icf.CollectionType != "tvshows") continue;

                try
                {
                    var opts = _libraryManager.GetLibraryOptions(cf);
                    if (opts?.EnableAutomaticSeriesGrouping == true)
                        tvLibraries.Add(cf);
                }
                catch (Exception ex)
                {
                    _logger.Warn("StrmCompanion MergeVersion: could not read library options for '{0}': {1}",
                        cf.Name, ex.Message);
                }
            }

            _logger.Info("StrmCompanion MergeVersion: TV libraries with auto-grouping: {0}",
                string.Join(", ", tvLibraries.Select(l => l.Name)));
            return tvLibraries;
        }

        // Series that share a provider id with another series but not yet its PresentationUniqueKey,
        // i.e. Emby's automatic series grouping has not combined them. Groups whose members already
        // share one key are counted in alreadyGrouped and left alone.
        private List<Series> FindUngroupedDuplicateSeries(long[] parents, out int alreadyGrouped)
        {
            alreadyGrouped = 0;
            var result = new List<Series>();
            foreach (var group in FindDuplicateSeriesGroups(parents))
            {
                var keys = group.Select(s => s.PresentationUniqueKey ?? string.Empty)
                                .Distinct(StringComparer.Ordinal)
                                .Count();
                if (keys == 1)
                    alreadyGrouped++;
                else
                    result.AddRange(group);
            }
            return result;
        }

        private List<List<Series>> FindDuplicateSeriesGroups(long[] parents)
        {
            var allSeries = _libraryManager.GetItemList(new InternalItemsQuery
            {
                IncludeItemTypes = new[] { "Series" },
                IsVirtualItem = false,
                AncestorIds = parents
            }).OfType<Series>().ToList();

            var parentMap = allSeries.ToDictionary(s => s.InternalId, s => s.InternalId);
            var keyToIds = new Dictionary<string, List<long>>(StringComparer.OrdinalIgnoreCase);

            foreach (var s in allSeries)
            {
                if (s.ProviderIds == null) continue;
                foreach (var pk in ProviderKeys)
                {
                    string val;
                    if (!s.ProviderIds.TryGetValue(pk, out val) || string.IsNullOrEmpty(val)) continue;
                    var composite = pk + ":" + val.Trim();
                    List<long> list;
                    if (!keyToIds.TryGetValue(composite, out list))
                        keyToIds[composite] = list = new List<long>();
                    list.Add(s.InternalId);
                }
            }

            foreach (var list in keyToIds.Values)
            {
                if (list.Count < 2) continue;
                var root = list[0];
                for (int i = 1; i < list.Count; i++)
                    Union(root, list[i], parentMap);
            }

            var idToSeries = allSeries.ToDictionary(s => s.InternalId);
            return parentMap.Keys
                .GroupBy(id => Find(id, parentMap))
                .Where(g => g.Count() >= 2)
                .Select(g => g.Select(id => idToSeries[id]).ToList())
                .ToList();
        }

        private List<Series> FindInconsistentSeries(long[] parents)
        {
            var episodes = _libraryManager.GetItemList(new InternalItemsQuery
            {
                IncludeItemTypes = new[] { "Episode" },
                IsVirtualItem = false,
                AncestorIds = parents
            }).OfType<Episode>().ToList();

            var seriesById = new Dictionary<long, Series>();
            var inconsistent = new Dictionary<long, Series>();
            foreach (var ep in episodes)
            {
                if (string.IsNullOrEmpty(ep.SeriesPresentationUniqueKey)) continue;
                if (inconsistent.ContainsKey(ep.SeriesId)) continue;

                Series series;
                if (!seriesById.TryGetValue(ep.SeriesId, out series))
                {
                    series = _libraryManager.GetItemById(ep.SeriesId) as Series;
                    seriesById[ep.SeriesId] = series;
                }
                if (series == null) continue;

                if (!string.Equals(ep.SeriesPresentationUniqueKey, series.PresentationUniqueKey,
                    StringComparison.Ordinal))
                {
                    inconsistent[series.InternalId] = series;
                }
            }

            return inconsistent.Values.ToList();
        }

        // Refreshes each series unless it was refreshed before and its PresentationUniqueKey has not
        // changed since. Returns the number of series refreshed.
        private async Task<int> RefreshSeriesIfChangedAsync(List<Series> seriesList, CancellationToken ct)
        {
            int refreshed = 0;
            foreach (var series in seriesList)
            {
                ct.ThrowIfCancellationRequested();

                string keyAfterLastRefresh;
                if (_refreshedSeriesKeys.TryGetValue(series.InternalId, out keyAfterLastRefresh) &&
                    string.Equals(keyAfterLastRefresh, series.PresentationUniqueKey, StringComparison.Ordinal))
                    continue;

                await RefreshSeriesAsync(series, ct).ConfigureAwait(false);
                refreshed++;

                var current = _libraryManager.GetItemById(series.InternalId) ?? series;
                _refreshedSeriesKeys[series.InternalId] = current.PresentationUniqueKey;
            }
            return refreshed;
        }

        private List<CollectionFolder> GetAllTvLibraries()
        {
            return _libraryManager.QueryItems(new InternalItemsQuery
            {
                IncludeItemTypes = new[] { "CollectionFolder" }
            }).Items
                .OfType<CollectionFolder>()
                .Where(cf => (cf as ICollectionFolder)?.CollectionType == "tvshows")
                .ToList();
        }

        private void ExecuteMergeEpisodes(long[] parents, JobInfo job, CancellationToken ct)
        {
            var episodes = _libraryManager.GetItemList(new InternalItemsQuery
            {
                IncludeItemTypes = new[] { "Episode" },
                IsVirtualItem = false,
                AncestorIds = parents
            }).OfType<Episode>()
              .Where(e => e.ProviderIds != null && ProviderKeys.Any(pk =>
              {
                  string v;
                  return e.ProviderIds.TryGetValue(pk, out v) && !string.IsNullOrEmpty(v);
              }))
              .ToList();

            var parentMap = episodes.ToDictionary(e => e.InternalId, e => e.InternalId);
            var keyToIds  = new Dictionary<string, List<long>>(StringComparer.OrdinalIgnoreCase);

            foreach (var ep in episodes)
            {
                foreach (var pk in ProviderKeys)
                {
                    string val;
                    if (!ep.ProviderIds.TryGetValue(pk, out val) || string.IsNullOrEmpty(val)) continue;
                    var composite = pk + ":" + val.Trim();
                    List<long> list;
                    if (!keyToIds.TryGetValue(composite, out list))
                        keyToIds[composite] = list = new List<long>();
                    list.Add(ep.InternalId);
                }
            }

            foreach (var list in keyToIds.Values)
            {
                if (list.Count < 2) continue;
                var root = list[0];
                for (int i = 1; i < list.Count; i++)
                    Union(root, list[i], parentMap);
            }

            var idToEpisode = episodes.ToDictionary(e => e.InternalId);
            var groups = parentMap.Keys
                .GroupBy(id => Find(id, parentMap))
                .Where(g => g.Count() >= 2)
                .Select(g => g.Select(id => (BaseItem)idToEpisode[id]).ToList())
                .Where(group => !AlreadyMerged(group))
                .ToList();

            _logger.Info("StrmCompanion MergeVersion: found {0} episode group(s) to merge in this batch", groups.Count);

            foreach (var group in groups)
            {
                ct.ThrowIfCancellationRequested();
                MergeGroup(group, job);
            }
        }

        private long[][] PrepareMergeMovies(CollectionFolder currentScanLibrary)
        {
            var cfg = Plugin.Instance.Configuration;

            if (currentScanLibrary != null)
            {
                _logger.Info("StrmCompanion MergeVersion: post-scan trigger for library '{0}'", currentScanLibrary.Name);
                return new[] { new[] { currentScanLibrary.InternalId } };
            }

            var allMovieLibs = _libraryManager.QueryItems(new InternalItemsQuery
            {
                IncludeItemTypes = new[] { "CollectionFolder" }
            }).Items
                .Where(f => (f as ICollectionFolder)?.CollectionType == "movies")
                .ToList();

            if (allMovieLibs.Count == 0)
                return new long[0][];

            _logger.Info("StrmCompanion MergeVersion: movie libraries: {0}",
                string.Join(", ", allMovieLibs.Select(f => f.Name)));

            if (cfg.MergeMoviesScope == "LibraryScope")
                return allMovieLibs.Select(f => new[] { f.InternalId }).ToArray();

            // GlobalScope (default): all libraries merged together
            return new[] { allMovieLibs.Select(f => f.InternalId).ToArray() };
        }

        private void ExecuteMergeMovies(long[] parents, JobInfo job, CancellationToken ct)
        {
            var movies = _libraryManager.GetItemList(new InternalItemsQuery
            {
                IncludeItemTypes = new[] { "Movie" },
                IsVirtualItem = false,
                AncestorIds = parents
            }).OfType<Movie>()
              .ToList();

            var groups = FindMergeGroups(movies.Cast<BaseItem>().ToList());
            _logger.Info("StrmCompanion MergeVersion: found {0} movie group(s) to merge in this batch", groups.Count);

            foreach (var group in groups)
            {
                ct.ThrowIfCancellationRequested();
                MergeGroup(group, job);
            }
        }

        private async Task RefreshSeriesAsync(Series series, CancellationToken ct)
        {
            try
            {
                var libraryOptions = _libraryManager.GetLibraryOptions(series);
                var refreshOptions = RefreshOptionsFactory.FullMetadataRefresh(_logger, _fileSystem);
                await _providerManager
                    .RefreshSingleItem(series, refreshOptions, new BaseItem[0], libraryOptions, ct)
                    .ConfigureAwait(false);
                _logger.Info("StrmCompanion MergeVersion: refreshed series '{0}'", series.Name);
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex)
            {
                _logger.Warn("StrmCompanion MergeVersion: refresh failed for series '{0}': {1}",
                    series.Name, ex.Message);
            }
        }

        // Groups items that share any provider ID using union-find so transitively linked items are merged.
        private List<List<BaseItem>> FindMergeGroups(List<BaseItem> items)
        {
            var parentMap = new Dictionary<long, long>(items.Count);
            foreach (var item in items)
                parentMap[item.InternalId] = item.InternalId;

            var keyToIds = new Dictionary<string, List<long>>(StringComparer.OrdinalIgnoreCase);
            foreach (var item in items)
            {
                if (item.ProviderIds == null) continue;
                foreach (var pk in ProviderKeys)
                {
                    string val;
                    if (!item.ProviderIds.TryGetValue(pk, out val) || string.IsNullOrEmpty(val)) continue;
                    var composite = pk + ":" + val.Trim();
                    List<long> list;
                    if (!keyToIds.TryGetValue(composite, out list))
                        keyToIds[composite] = list = new List<long>();
                    list.Add(item.InternalId);
                }
            }

            foreach (var list in keyToIds.Values)
            {
                if (list.Count < 2) continue;
                var root = list[0];
                for (int i = 1; i < list.Count; i++)
                    Union(root, list[i], parentMap);
            }

            var idToItem = items.ToDictionary(i => i.InternalId);

            return parentMap.Keys
                .GroupBy(id => Find(id, parentMap))
                .Where(g => g.Count() >= 2)
                .Select(g => g.Select(id => idToItem[id]).ToList())
                .Where(group => !AlreadyMerged(group))
                .ToList();
        }

        private static bool AlreadyMerged(List<BaseItem> group)
        {
            var video = group[0] as Video;
            if (video == null) return false;
            var altIds = new HashSet<long>(video.GetAlternateVersionIds());
            return group.Skip(1).All(item => altIds.Contains(item.InternalId));
        }

        private void MergeGroup(List<BaseItem> group, JobInfo job)
        {
            var primary = group[0];
            var title   = GetDisplayTitle(primary);
            try
            {
                _libraryManager.MergeItems(group.ToArray());
                var label = $"Merged {group.Count} versions";
                _logger.Info("StrmCompanion MergeVersion: {0} — {1}", title, label);
                _jobManager.AddEpisodeResult(job.JobId, primary.InternalId, label);
                _jobManager.SetItemTitle(job.JobId, primary.InternalId, title);
            }
            catch (Exception ex)
            {
                _logger.Warn("StrmCompanion MergeVersion: MergeItems failed for '{0}': {1}",
                    title, ex.Message);
                _jobManager.AddEpisodeResult(job.JobId, primary.InternalId, "Error: " + ex.Message);
                _jobManager.SetItemTitle(job.JobId, primary.InternalId, title);
            }
        }

        private string GetDisplayTitle(BaseItem item)
        {
            if (item is Episode ep)
            {
                var series = _libraryManager.GetItemById(ep.SeriesId);
                return (series?.Name ?? ep.SeriesName ?? "Unknown series") + " — " + ep.Name;
            }
            return item.Name ?? item.InternalId.ToString();
        }

        private static long Find(long x, Dictionary<long, long> parent)
        {
            if (parent[x] == x) return x;
            return parent[x] = Find(parent[x], parent);
        }

        private static void Union(long x, long y, Dictionary<long, long> parent)
        {
            var rx = Find(x, parent);
            var ry = Find(y, parent);
            if (rx != ry) parent[rx] = ry;
        }
    }
}

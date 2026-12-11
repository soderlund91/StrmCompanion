define(['emby-button', 'emby-select', 'emby-input'], function () {
    'use strict';

    // ------------------------------------------------------------------ helpers
    function escapeHtml(str) {
        return String(str)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    function toMMSS(seconds) {
        if (seconds == null) return '-';
        var s = Math.round(seconds);
        return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
    }

    function apiGet(path) {
        return window.ApiClient.getJSON(window.ApiClient.getUrl(path));
    }

    function apiPost(path, body) {
        return fetch(window.ApiClient.getUrl(path), {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-MediaBrowser-Token': window.ApiClient.accessToken()
            },
            body: body !== undefined ? JSON.stringify(body) : undefined
        }).then(function (r) { return r.json(); });
    }

    function apiDelete(path) {
        return fetch(window.ApiClient.getUrl(path), {
            method: 'DELETE',
            headers: { 'X-MediaBrowser-Token': window.ApiClient.accessToken() }
        });
    }

    // ================================================================== MAIN MODULE
    return function (view) {

        // Shared state
        var introJobId    = null;
        var modalListenersAttached = false;
        var introPoll     = null;
        var currentSeriesId = null;
        var currentSeasonId = null;
        var mediaJobId       = null;
        var mediaPoll        = null;
        var mediaJobWatch    = null;
        var mediaCancelledJobId = null;
        var mediaLiveRendered = {};
        var mediaStatsTick   = 0;
        var mediaResultsSeen = 0;
        var mediaStatsBusy   = false;
        var mergeJobId       = null;
        var mergePoll        = null;
        var mergeLiveRendered = {};
        var splitJobId       = null;
        var splitPoll        = null;
        var splitLiveRendered = {};
        var allMovies        = [];
        var moviesLoaded     = false;

        // Queue state
        var queueItems        = [];   // { seriesId, seasonId, seriesName, seasonName, status }
        var queueRunning      = false;
        var viewShownBefore   = false;
        var currentQueueIndex = -1;
        var allEpisodeResults = [];   // { item, results:{}, status }

        // ============================================================= TAB SWITCHING
        // Remembered so coming back to the page, e.g. after switching browser tabs, keeps the tab that was open.
        var TAB_KEY = 'strmcompanion-main-tab';
        var lastMainTab = 'home';
        try { lastMainTab = sessionStorage.getItem(TAB_KEY) || 'home'; } catch (e) { }

        view.querySelectorAll('.sc-main-tab-btn').forEach(function (btn) {
            btn.addEventListener('click', function () {
                var target = btn.getAttribute('data-sc-main');
                lastMainTab = target;
                try { sessionStorage.setItem(TAB_KEY, target); } catch (e) { }

                view.querySelectorAll('.sc-main-tab-btn').forEach(function (b) {
                    b.classList.toggle('active', b === btn);
                });
                view.querySelector('#scMainHome').style.display  = target === 'home'  ? '' : 'none';
                view.querySelector('#scMainIntro').style.display = target === 'intro' ? '' : 'none';
                view.querySelector('#scMainMedia').style.display = target === 'media' ? '' : 'none';
                view.querySelector('#scMainMerge').style.display = target === 'merge' ? '' : 'none';

                if (target === 'media') { loadMediaStats(); loadMediaInfoSettings(); loadMediaLastRun(); }
                if (target === 'merge') loadMergeSettings();
            });
        });

        // ============================================================= INTRO DETECTION

        // ---- series / seasons ----
        var allSeries = [];

        function loadSeries() {
            var input = view.querySelector('#seriesSearch');
            input.placeholder = 'Loading series...';
            input.disabled = true;
            apiGet('strmcompanion/series')
                .then(function (series) {
                    allSeries = series || [];
                    input.placeholder = 'Type to search...';
                    input.disabled = false;
                })
                .catch(function (err) {
                    console.error('StrmCompanion: series error', err);
                    input.placeholder = 'Error: could not load series';
                    input.disabled = false;
                });
        }

        // ---- movies (loaded on demand, only when the split picker needs them) ----
        function loadMovies() {
            if (moviesLoaded) return;
            moviesLoaded = true;
            var input = view.querySelector('#splitMovieSearch');
            input.placeholder = 'Loading movies...';
            input.disabled = true;
            apiGet('strmcompanion/movies')
                .then(function (movies) {
                    allMovies = movies || [];
                    input.placeholder = 'Type to search...';
                    input.disabled = false;
                })
                .catch(function (err) {
                    console.error('StrmCompanion: movies error', err);
                    moviesLoaded = false;
                    input.placeholder = 'Error: could not load movies';
                    input.disabled = false;
                });
        }

        // Wires a type-ahead input to a dropdown of { Id, Name } items.
        function wireAutocomplete(inputSel, dropdownSel, getItems, onPick, onClear) {
            var input = view.querySelector(inputSel);
            var dropdown = view.querySelector(dropdownSel);

            function filter() {
                var q = input.value.trim().toLowerCase();
                if (!q) { dropdown.style.display = 'none'; return; }
                var matches = getItems().filter(function (it) {
                    return it.Name.toLowerCase().indexOf(q) !== -1;
                });
                if (!matches.length) { dropdown.style.display = 'none'; return; }
                dropdown.innerHTML = '';
                matches.slice(0, 60).forEach(function (it) {
                    var item = document.createElement('div');
                    item.className = 'sc-series-item';
                    item.textContent = it.Name;
                    item.addEventListener('mousedown', function (e) {
                        e.preventDefault();
                        input.value = it.Name;
                        dropdown.style.display = 'none';
                        onPick(it.Id, it.Name);
                    });
                    dropdown.appendChild(item);
                });
                dropdown.style.display = 'block';
            }

            input.addEventListener('input', function () {
                if (!input.value.trim()) onClear();
                filter();
            });
            input.addEventListener('focus', function () {
                if (input.value.trim()) filter();
            });
            input.addEventListener('blur', function () {
                setTimeout(function () { dropdown.style.display = 'none'; }, 150);
            });
        }

        function pickSeries(id, name) {
            view.querySelector('#selectedSeriesId').value = id;
            view.querySelector('#selectedSeriesName').value = name;
            currentSeriesId = String(id);
            loadSeasons(currentSeriesId);
            loadMarkers(currentSeriesId, true);
        }

        function clearSeriesSelection() {
            view.querySelector('#selectedSeriesId').value = '';
            view.querySelector('#selectedSeriesName').value = '';
            currentSeriesId = null;
            hideMarkers();
            var sel = view.querySelector('#selectSeason');
            sel.innerHTML = '<option value="">- Select a series first -</option>';
            sel.disabled = true;
            view.querySelector('#btnAddToQueue').disabled = true;
        }

        function loadSeasons(seriesId) {
            var selSeason = view.querySelector('#selectSeason');
            selSeason.disabled = true;
            view.querySelector('#btnAddToQueue').disabled = true;
            selSeason.innerHTML = '<option value="">- Loading seasons... -</option>';
            hideMarkers();

            apiGet('strmcompanion/series/' + seriesId + '/seasons')
                .then(function (seasons) {
                    selSeason.innerHTML = '<option value="">All seasons</option>';
                    (seasons || []).forEach(function (s) {
                        var opt = document.createElement('option');
                        opt.value = s.Id;
                        opt.textContent = s.Name;
                        selSeason.appendChild(opt);
                    });
                    selSeason.disabled = false;
                    view.querySelector('#btnAddToQueue').disabled = false;
                })
                .catch(function (err) {
                    console.error('StrmCompanion: seasons error', err);
                    selSeason.innerHTML = '<option value="">Error loading seasons</option>';
                });
        }

        // ---- markers ----
        function hideMarkers() {
            view.querySelector('#markersExpandWrap').style.display = 'none';
            currentSeasonId = null;
        }

        function loadMarkers(id, seriesView) {
            if (seriesView) {
                currentSeasonId = null;
            } else {
                currentSeasonId = id;
            }
            var wrap    = view.querySelector('#markersExpandWrap');
            var hdr     = view.querySelector('#markersHeader');
            var expBody = view.querySelector('#markersExpandBody');
            var loading   = view.querySelector('#markersLoading');
            var table     = view.querySelector('#markersTable');
            var tbody     = view.querySelector('#markersBody');
            var colSeason = view.querySelector('#colSeason');
            var btnDelSeasonMarkers = view.querySelector('#btnDeleteSeasonMarkers');
            var btnDelSeasonAll     = view.querySelector('#btnDeleteSeasonAll');

            btnDelSeasonMarkers.style.display = seriesView ? 'none' : '';
            btnDelSeasonAll.style.display     = seriesView ? 'none' : '';

            wrap.style.display = '';
            if (!hdr.classList.contains('sc-open')) {
                hdr.classList.add('sc-open');
                expBody.style.display = '';
            }
            loading.style.display = '';
            loading.textContent = 'Loading markers...';
            table.style.display = 'none';
            tbody.innerHTML = '';
            colSeason.style.display = seriesView ? '' : 'none';

            var path = seriesView
                ? 'strmcompanion/intro/markers/series/' + id
                : 'strmcompanion/intro/markers/season/' + id;

            apiGet(path)
                .then(function (episodes) {
                    loading.style.display = 'none';
                    if (!episodes || episodes.length === 0) {
                        loading.textContent = seriesView ? 'No episodes found.' : 'No episodes found in this season.';
                        loading.style.display = '';
                        return;
                    }
                    episodes.forEach(function (ep) {
                        var tr  = document.createElement('tr');
                        var len = ep.HasMarkers ? toMMSS(ep.IntroEndSeconds - ep.IntroStartSeconds) : '-';
                        var delBtn = ep.HasMarkers
                            ? '<button class="sc-btn-delete-ep emby-button sc-btn-danger" data-epid="' + ep.EpisodeId + '">Delete</button>'
                            : '';
                        var seasonCell = seriesView ? '<td>' + escapeHtml(ep.SeasonName || '') + '</td>' : '';
                        tr.innerHTML =
                            seasonCell +
                            '<td>' + (ep.EpisodeIndex != null ? ep.EpisodeIndex : '-') + '</td>' +
                            '<td>' + escapeHtml(ep.EpisodeName || '') + '</td>' +
                            '<td>' + (ep.HasMarkers ? toMMSS(ep.IntroStartSeconds) : '-') + '</td>' +
                            '<td>' + (ep.HasMarkers ? toMMSS(ep.IntroEndSeconds)   : '-') + '</td>' +
                            '<td>' + len + '</td>' +
                            '<td>' + (ep.HasMarkers
                                ? '<span class="sc-badge-green">Set</span>'
                                : '<span class="sc-badge-none">None</span>') + '</td>' +
                            '<td>' + delBtn + '</td>';
                        tbody.appendChild(tr);
                    });
                    table.style.display = '';
                })
                .catch(function (err) {
                    console.error('StrmCompanion: markers error', err);
                    loading.textContent = 'Could not load markers.';
                    loading.style.display = '';
                });
        }

        function reloadCurrentMarkers() {
            var seasonId = view.querySelector('#selectSeason').value;
            if (seasonId) {
                loadMarkers(seasonId, false);
            } else if (currentSeriesId) {
                loadMarkers(currentSeriesId, true);
            }
        }

        function loadFingerprintDatabase() {
            var loading = view.querySelector('#fpDbLoading');
            var empty   = view.querySelector('#fpDbEmpty');
            var table   = view.querySelector('#fpDbTable');
            var tbody   = view.querySelector('#fpDbTbody');

            loading.style.display = '';
            empty.style.display   = 'none';
            table.style.display   = 'none';
            tbody.innerHTML       = '';

            apiGet('strmcompanion/fingerprints')
                .then(function (rows) {
                    loading.style.display = 'none';
                    if (!rows || rows.length === 0) {
                        empty.style.display = '';
                        return;
                    }
                    rows.forEach(function (row) {
                        var hasSeasons = row.Seasons && row.Seasons.length > 0;
                        var uid = 'fpdb-' + row.SeriesId;

                        var seriesTr = document.createElement('tr');
                        seriesTr.innerHTML =
                            '<td>' +
                                (hasSeasons
                                    ? '<button class="sc-fpdb-toggle emby-button" data-target="' + uid + '" style="padding:2px 4px;margin-right:4px;min-width:0;background:none;border:none;cursor:pointer;vertical-align:middle;"><i class="md-icon sc-fpdb-chevron" style="font-size:18px;">chevron_right</i></button>'
                                    : '<span style="display:inline-block;width:26px;"></span>') +
                                escapeHtml(row.SeriesName) +
                            '</td>' +
                            '<td style="text-align:center;">' + row.EpisodeCount + '</td>' +
                            '<td style="text-align:right;white-space:nowrap;">' +
                                '<button class="sc-fpdb-del-fp emby-button sc-btn-danger" data-sid="' + row.SeriesId + '" style="margin-right:4px;">Delete fingerprints</button>' +
                                '<button class="sc-fpdb-del-db emby-button sc-btn-danger" data-sid="' + row.SeriesId + '" style="margin-right:4px;">Delete from database</button>' +
                                '<button class="sc-fpdb-del-all emby-button sc-btn-danger" data-sid="' + row.SeriesId + '">Delete all</button>' +
                            '</td>';
                        tbody.appendChild(seriesTr);

                        if (hasSeasons) {
                            row.Seasons.forEach(function (season) {
                                var seasonTr = document.createElement('tr');
                                seasonTr.classList.add('sc-fpdb-season-row');
                                seasonTr.setAttribute('data-parent', uid);
                                seasonTr.style.display = 'none';
                                seasonTr.innerHTML =
                                    '<td style="padding-left:36px;font-size:13px;color:#aaa;">' + escapeHtml(season.SeasonName) + '</td>' +
                                    '<td style="text-align:center;font-size:13px;color:#aaa;">' + season.EpisodeCount + '</td>' +
                                    '<td style="text-align:right;white-space:nowrap;">' +
                                        '<button class="sc-fpdb-del-fp emby-button sc-btn-danger" data-seasonid="' + season.SeasonId + '" style="margin-right:4px;">Delete fingerprints</button>' +
                                        '<button class="sc-fpdb-del-db emby-button sc-btn-danger" data-seasonid="' + season.SeasonId + '" style="margin-right:4px;">Delete from database</button>' +
                                        '<button class="sc-fpdb-del-all emby-button sc-btn-danger" data-seasonid="' + season.SeasonId + '">Delete all</button>' +
                                    '</td>';
                                tbody.appendChild(seasonTr);
                            });
                        }
                    });
                    table.style.display = '';
                })
                .catch(function (err) {
                    console.error('StrmCompanion: fingerprint database load error', err);
                    loading.textContent = 'Could not load fingerprint database.';
                    loading.style.display = '';
                });
        }

        function confirmDelete(msg, path, afterFn) {
            if (!confirm(msg)) return;
            apiDelete(path)
                .then(afterFn)
                .catch(function (err) {
                    console.error('StrmCompanion: delete error', err);
                    window.Dashboard.alert('Could not delete.');
                });
        }

        // ---- queue management ----
        function renderQueue() {
            var tbody   = view.querySelector('#queueBody');
            var table   = view.querySelector('#queueTable');
            var empty   = view.querySelector('#queueEmpty');
            var btnRun  = view.querySelector('#btnRunQueue');
            var btnClear = view.querySelector('#btnClearQueue');

            if (queueItems.length === 0) {
                table.style.display = 'none';
                empty.style.display = '';
                btnRun.disabled  = true;
                btnClear.disabled = true;
                return;
            }

            var hasPending = queueItems.some(function (it) { return it.status === 'pending'; });
            table.style.display  = '';
            empty.style.display  = 'none';
            btnClear.disabled    = queueRunning;
            btnRun.disabled      = queueRunning || !hasPending;

            tbody.innerHTML = '';
            queueItems.forEach(function (item, idx) {
                var tr = document.createElement('tr');
                if (item.status === 'running') tr.classList.add('sc-queue-running');

                var badge;
                if (item.status === 'pending') {
                    badge = '<span class="sc-badge-none">In queue</span>';
                } else if (item.status === 'running') {
                    badge = '<span class="sc-badge-ok" style="display:inline-flex;align-items:center;gap:5px;">' +
                            '<span class="sc-spinner" style="width:10px;height:10px;border-width:2px;flex-shrink:0;"></span>Running</span>';
                } else if (item.status === 'done') {
                    badge = '<span class="sc-badge-green">Complete</span>';
                } else if (item.status === 'failed') {
                    badge = '<span class="sc-badge-err">Failed</span>';
                } else {
                    badge = '<span class="sc-badge-none">Cancelled</span>';
                }

                var removeBtn = (item.status === 'pending' && !queueRunning)
                    ? '<button class="sc-queue-remove emby-button sc-btn-danger" data-idx="' + idx + '" style="font-size:11px;padding:2px 8px;white-space:nowrap;">Delete from queue</button>'
                    : '';

                tr.innerHTML =
                    '<td>' + (idx + 1) + '</td>' +
                    '<td>' + escapeHtml(item.seriesName) + '</td>' +
                    '<td>' + escapeHtml(item.seasonName || 'All seasons') + '</td>' +
                    '<td>' + badge + '</td>' +
                    '<td>' + removeBtn + '</td>';
                tbody.appendChild(tr);
            });
        }

        function addToQueue() {
            var seasonSel  = view.querySelector('#selectSeason');
            var seriesId   = parseInt(view.querySelector('#selectedSeriesId').value, 10);
            if (!seriesId) return;
            var seasonId   = seasonSel.value ? parseInt(seasonSel.value, 10) : null;
            var seriesName = view.querySelector('#selectedSeriesName').value;
            var seasonName = seasonId ? seasonSel.options[seasonSel.selectedIndex].textContent : null;

            var duplicate = queueItems.some(function (it) {
                return it.seriesId === seriesId && it.seasonId === seasonId && it.status === 'pending';
            });
            if (duplicate) return;

            queueItems.push({ seriesId: seriesId, seasonId: seasonId, seriesName: seriesName, seasonName: seasonName, status: 'pending' });
            renderQueue();
        }

        function removeFromQueue(idx) {
            if (queueRunning) return;
            queueItems.splice(idx, 1);
            renderQueue();
        }

        function clearQueue() {
            if (queueRunning) return;
            queueItems = [];
            renderQueue();
        }

        function runQueue() {
            var hasPending = queueItems.some(function (it) { return it.status === 'pending'; });
            if (!hasPending || queueRunning) return;
            queueRunning      = true;
            currentQueueIndex = 0;
            allEpisodeResults = [];
            processNextQueueItem();
        }

        function processNextQueueItem() {
            while (currentQueueIndex < queueItems.length &&
                   queueItems[currentQueueIndex].status !== 'pending') {
                currentQueueIndex++;
            }

            if (currentQueueIndex >= queueItems.length) {
                queueRunning = false;
                renderQueue();
                showQueueResults();
                return;
            }

            var item = queueItems[currentQueueIndex];
            item.status = 'running';
            renderQueue();
            showQueueProgress(item, currentQueueIndex + 1, queueItems.length);

            var body = { SeriesId: item.seriesId };
            if (item.seasonId) body.SeasonId = item.seasonId;

            apiPost('strmcompanion/intro/run', body)
                .then(function (resp) {
                    introJobId = resp.JobId;
                    startIntroPoll();
                })
                .catch(function (err) {
                    console.error('StrmCompanion: run failed', err);
                    item.status = 'failed';
                    allEpisodeResults.push({ item: item, results: {}, status: 'failed' });
                    renderQueue();
                    if (queueRunning) {
                        currentQueueIndex++;
                        processNextQueueItem();
                    } else {
                        showQueueResults();
                    }
                });
        }

        function showQueueView() {
            view.querySelector('#queueAddForm').style.display         = '';
            view.querySelector('#queueSection').style.display          = '';
            view.querySelector('#introProgressSection').style.display  = 'none';
            view.querySelector('#introResultsSection').style.display   = 'none';
            stopIntroPoll();
        }

        function showQueueProgress(item, pos, total) {
            view.querySelector('#queueAddForm').style.display         = 'none';
            view.querySelector('#introProgressSection').style.display  = '';
            view.querySelector('#introResultsSection').style.display   = 'none';

            var label = item.seriesName + ' · ' + (item.seasonName || 'All seasons');
            view.querySelector('#introProgressTitle').textContent    = 'Processing (' + pos + ' / ' + total + ')';
            view.querySelector('#introProgressSubtitle').textContent = label;
            view.querySelector('#introProgressBar').style.width      = '0%';
            view.querySelector('#introStatusText').textContent       = 'Preparing...';
        }

        function showQueueResults() {
            view.querySelector('#queueAddForm').style.display         = 'none';
            view.querySelector('#introProgressSection').style.display  = 'none';
            view.querySelector('#introResultsSection').style.display   = '';

            var titleEl   = view.querySelector('#introResultTitle');
            var summaryEl = view.querySelector('#introResultSummary');
            var tbody     = view.querySelector('#introResultRows');

            var doneCount   = allEpisodeResults.filter(function (r) { return r.status === 'done'; }).length;
            var failedCount = allEpisodeResults.filter(function (r) { return r.status === 'failed'; }).length;
            var cancCount   = allEpisodeResults.filter(function (r) { return r.status === 'cancelled'; }).length;

            if (doneCount > 0) {
                titleEl.textContent = 'Done!';
                titleEl.style.color = '#00a4dc';
            } else if (cancCount > 0 && failedCount === 0) {
                titleEl.textContent = 'Cancelled';
                titleEl.style.color = '#aaa';
            } else {
                titleEl.textContent = 'Failed';
                titleEl.style.color = '#cc0000';
            }

            var parts = [];
            if (doneCount > 0)   parts.push(doneCount + ' completed');
            if (failedCount > 0) parts.push(failedCount + ' failed');
            if (cancCount > 0)   parts.push(cancCount + ' cancelled');
            summaryEl.textContent = parts.join(', ') + '.';

            tbody.innerHTML = '';
            allEpisodeResults.forEach(function (r) {
                var seriesLabel = r.item.seriesName + ' · ' + (r.item.seasonName || 'All seasons');
                var results = r.results || {};
                var keys = Object.keys(results);
                if (keys.length === 0) {
                    var tr = document.createElement('tr');
                    var statusMsg = r.status === 'cancelled' ? 'Cancelled' : r.status === 'failed' ? 'Failed' : '';
                    tr.innerHTML =
                        '<td>' + escapeHtml(seriesLabel) + '</td>' +
                        '<td>–</td>' +
                        '<td><span class="sc-badge-none">' + escapeHtml(statusMsg) + '</span></td>';
                    tbody.appendChild(tr);
                } else {
                    keys.forEach(function (epId) {
                        var msg = results[epId] || '';
                        var isError = msg === 'Fingerprinting failed' || msg === 'No intro found' || msg.indexOf('failed') !== -1;
                        var tr = document.createElement('tr');
                        tr.innerHTML =
                            '<td>' + escapeHtml(seriesLabel) + '</td>' +
                            '<td>' + escapeHtml(String(epId)) + '</td>' +
                            '<td><span class="' + (isError ? 'sc-badge-none' : 'sc-badge-green') + '">' + escapeHtml(msg) + '</span></td>';
                        tbody.appendChild(tr);
                    });
                }
            });
        }

        // ---- intro job polling ----
        function startIntroPoll() {
            stopIntroPoll();
            introPoll = setInterval(pollIntroJob, 2000);
        }
        function stopIntroPoll() {
            if (introPoll) { clearInterval(introPoll); introPoll = null; }
        }
        function pollIntroJob() {
            if (!introJobId) return;
            apiGet('strmcompanion/intro/job/' + introJobId)
                .then(function (job) {
                    view.querySelector('#introProgressBar').style.width = (job.ProgressPercent || 0) + '%';
                    view.querySelector('#introStatusText').textContent   = job.CurrentActivity || job.Status || '';
                    if (job.Status === 'Completed' || job.Status === 'Failed' || job.Status === 'Cancelled') {
                        stopIntroPoll();
                        var item = queueItems[currentQueueIndex];
                        if (item) {
                            item.status = job.Status === 'Completed' ? 'done' :
                                          job.Status === 'Failed'    ? 'failed' : 'cancelled';
                            allEpisodeResults.push({ item: item, results: job.EpisodeResults || {}, status: item.status });
                        }
                        if (job.Status === 'Cancelled' || !queueRunning) {
                            queueRunning = false;
                            renderQueue();
                            showQueueResults();
                        } else {
                            currentQueueIndex++;
                            processNextQueueItem();
                        }
                    }
                })
                .catch(function () { stopIntroPoll(); });
        }

        function loadIntroLastRun() {
            apiGet('strmcompanion/intro/jobs')
                .then(function (jobs) {
                    var introJobs = (jobs || []).filter(function (j) { return j.TaskId === 'intro-detection'; });

                    var running = introJobs.find(function (j) {
                        return j.Status === 'Running' || j.Status === 'Queued';
                    });
                    if (running) {
                        introJobId = running.JobId;
                        queueRunning = true;
                        var syntheticItem = {
                            seriesId:   running.SeriesInternalId,
                            seasonId:   running.SeasonInternalId || null,
                            seriesName: running.SeriesName || 'Unknown series',
                            seasonName: running.SeasonName || null,
                            status:     'running'
                        };
                        queueItems        = [syntheticItem];
                        currentQueueIndex = 0;
                        showQueueProgress(syntheticItem, 1, 1);
                        view.querySelector('#introProgressBar').style.width = (running.ProgressPercent || 0) + '%';
                        view.querySelector('#introStatusText').textContent  = running.CurrentActivity || 'Resuming...';
                        startIntroPoll();
                    }
                })
                .catch(function () {});
        }

        // ---- intro event wiring ----
        wireAutocomplete('#seriesSearch', '#seriesDropdown',
            function () { return allSeries; }, pickSeries, clearSeriesSelection);

        view.querySelector('#selectSeason').addEventListener('change', function () {
            if (this.value) {
                loadMarkers(this.value, false);
            } else if (currentSeriesId) {
                loadMarkers(currentSeriesId, true);
            }
        });

        view.querySelector('#markersBody').addEventListener('click', function (e) {
            var btn = e.target.closest('.sc-btn-delete-ep');
            if (!btn) return;
            confirmDelete('Delete the intro marker for this episode?',
                'strmcompanion/intro/markers/episode/' + btn.getAttribute('data-epid'),
                reloadCurrentMarkers);
        });

        view.querySelector('#btnDeleteSeasonMarkers').addEventListener('click', function () {
            if (!currentSeasonId) return;
            confirmDelete('Delete ALL intro markers for this season?',
                'strmcompanion/intro/markers/season/' + currentSeasonId, reloadCurrentMarkers);
        });

        view.querySelector('#btnDeleteSeasonAll').addEventListener('click', function () {
            if (!currentSeasonId) return;
            confirmDelete('Clear the fingerprint cache for this season? Intro markers will be kept.',
                'strmcompanion/fingerprints/season/' + currentSeasonId, reloadCurrentMarkers);
        });

        view.querySelector('#btnDeleteSeriesMarkers').addEventListener('click', function () {
            if (!currentSeriesId) return;
            confirmDelete('Delete ALL intro markers for the entire series?',
                'strmcompanion/intro/markers/series/' + currentSeriesId, reloadCurrentMarkers);
        });

        view.querySelector('#btnDeleteSeriesAll').addEventListener('click', function () {
            if (!currentSeriesId) return;
            confirmDelete('Clear the fingerprint cache for the entire series? Intro markers will be kept.',
                'strmcompanion/fingerprints/series/' + currentSeriesId, reloadCurrentMarkers);
        });

        view.querySelector('#queueBody').addEventListener('click', function (e) {
            var btn = e.target.closest('.sc-queue-remove');
            if (!btn) return;
            removeFromQueue(parseInt(btn.getAttribute('data-idx'), 10));
        });

        view.querySelector('#fpDbTbody').addEventListener('click', function (e) {
            var toggle = e.target.closest('.sc-fpdb-toggle');
            if (toggle) {
                var target     = toggle.getAttribute('data-target');
                var seasonRows = view.querySelectorAll('.sc-fpdb-season-row[data-parent="' + target + '"]');
                var chevron    = toggle.querySelector('.sc-fpdb-chevron');
                var expanded   = seasonRows.length > 0 && seasonRows[0].style.display !== 'none';
                seasonRows.forEach(function (r) { r.style.display = expanded ? 'none' : ''; });
                if (chevron) chevron.textContent = expanded ? 'chevron_right' : 'expand_more';
                return;
            }

            var btn = e.target.closest('.sc-fpdb-del-fp, .sc-fpdb-del-db, .sc-fpdb-del-all');
            if (!btn) return;

            var sid      = btn.getAttribute('data-sid');
            var seasonId = btn.getAttribute('data-seasonid');
            var isAll    = btn.classList.contains('sc-fpdb-del-all');
            var isDb     = btn.classList.contains('sc-fpdb-del-db');

            var msg, path;
            if (seasonId) {
                if (isAll) {
                    msg  = 'Delete ALL intro markers AND fingerprint cache for this season?';
                    path = 'strmcompanion/intro/all/season/' + seasonId;
                } else if (isDb) {
                    msg  = 'Delete intro markers from the database for this season?';
                    path = 'strmcompanion/intro/markers/season/' + seasonId;
                } else {
                    msg  = 'Delete the fingerprint cache for this season?';
                    path = 'strmcompanion/fingerprints/season/' + seasonId;
                }
            } else {
                if (isAll) {
                    msg  = 'Delete ALL intro markers AND fingerprint cache for this series?';
                    path = 'strmcompanion/intro/all/series/' + sid;
                } else if (isDb) {
                    msg  = 'Delete intro markers from the database for this series?';
                    path = 'strmcompanion/intro/markers/series/' + sid;
                } else {
                    msg  = 'Delete the fingerprint cache for this series?';
                    path = 'strmcompanion/fingerprints/series/' + sid;
                }
            }
            confirmDelete(msg, path, loadFingerprintDatabase);
        });

        view.querySelector('#btnRefreshFpDb').addEventListener('click', loadFingerprintDatabase);

        view.querySelector('#btnAddToQueue').addEventListener('click', addToQueue);
        view.querySelector('#btnRunQueue').addEventListener('click', runQueue);
        view.querySelector('#btnClearQueue').addEventListener('click', clearQueue);

        view.querySelector('#btnCancel').addEventListener('click', function () {
            queueRunning = false;
            if (introJobId) apiDelete('strmcompanion/intro/job/' + introJobId);
            stopIntroPoll();
            var item = queueItems[currentQueueIndex];
            if (item && item.status === 'running') {
                item.status = 'cancelled';
                allEpisodeResults.push({ item: item, results: {}, status: 'cancelled' });
            }
            introJobId = null;
            renderQueue();
            showQueueResults();
        });

        view.querySelector('#btnBackToQueue').addEventListener('click', function () {
            introJobId = null;
            stopIntroPoll();
            view.querySelector('#introProgressBar').style.width = '0%';
            view.querySelector('#introStatusText').textContent  = 'Preparing...';
            showQueueView();
        });

        // ============================================================= MEDIA INFO

        function loadMediaStats() {
            // Never run two at once, since each one reads the whole library.
            if (mediaStatsBusy) return;
            mediaStatsBusy = true;

            var loading = view.querySelector('#statsLoading');
            var errEl   = view.querySelector('#statsError');

            loading.style.display = '';
            errEl.style.display   = 'none';

            apiGet('strmcompanion/mediainfo/stats')
                .then(function (stats) {
                    mediaStatsBusy = false;
                    loading.style.display = 'none';

                    var movies   = stats.Movies;
                    var episodes = stats.Episodes;
                    var all = {
                        Total:      movies.Total      + episodes.Total,
                        Scanned:    movies.Scanned    + episodes.Scanned,
                        NotScanned: movies.NotScanned + episodes.NotScanned,
                        Failed:     movies.Failed     + episodes.Failed,
                        Queued:     movies.Queued     + episodes.Queued
                    };
                    renderStatsRow('Movies', movies);
                    renderStatsRow('Episodes', episodes);
                    renderStatsRow('All', all);

                    view.querySelector('#mediaFailedCount').textContent = all.Failed;

                    var coverage = view.querySelector('#statsCoverage');
                    coverage.style.display = all.Total > 0 ? '' : 'none';
                    if (all.Total > 0) {
                        // Rounded down so 100% is only shown when every item really is scanned.
                        var pct = Math.floor(all.Scanned / all.Total * 100);
                        view.querySelector('#statsCoverageBar').style.width = pct + '%';
                        view.querySelector('#statsCoverageText').textContent = pct + '% of .strm files have media info';
                    }
                })
                .catch(function (err) {
                    console.error('StrmCompanion MediaInfo: stats error', err);
                    mediaStatsBusy = false;
                    loading.style.display = 'none';
                    errEl.style.display   = '';
                });
        }

        function renderStatsRow(prefix, row) {
            function cell(name) { return view.querySelector('#stat' + prefix + name); }
            cell('Total').textContent      = row.Total;
            cell('Scanned').textContent    = row.Scanned;
            cell('NotScanned').textContent = row.NotScanned;
            cell('Failed').textContent     = row.Failed;
            cell('Queued').textContent     = row.Queued;
            cell('NotScanned').classList.toggle('has-pending', row.NotScanned > 0);
            cell('Failed').classList.toggle('has-failed', row.Failed > 0);
            cell('Queued').classList.toggle('has-queued', row.Queued > 0);
        }

        function formatRetry(item) {
            if (item.RetryNow || new Date(item.NextRetryUtc) <= new Date()) return 'Next scan';
            return new Date(item.NextRetryUtc).toLocaleString();
        }

        function loadMediaFailed() {
            var list = view.querySelector('#mediaFailedList');
            list.innerHTML = '<span style="color:#aaa;">Loading failed items...</span>';
            apiGet('strmcompanion/mediainfo/failed')
                .then(function (result) {
                    view.querySelector('#mediaFailedCount').textContent = result.TotalCount;
                    view.querySelector('#btnRetryFailed').disabled = result.TotalCount === 0;
                    if (result.TotalCount === 0) {
                        list.innerHTML = '<span style="color:#aaa;">No failed items.</span>';
                        return;
                    }
                    // Without the retry wait every scan probes failed items, so a retry time would be wrong.
                    var showRetry = result.RetryDelayEnabled === true;
                    var rows = result.Items.map(function (item) {
                        return '<tr>' +
                            '<td>' + escapeHtml(item.Name || '') + '</td>' +
                            '<td>' + escapeHtml(item.LastError || '') + '</td>' +
                            '<td>' + item.FailureCount + '</td>' +
                            '<td>' + escapeHtml(new Date(item.LastAttemptUtc).toLocaleString()) + '</td>' +
                            (showRetry ? '<td>' + escapeHtml(formatRetry(item)) + '</td>' : '') +
                            '</tr>';
                    }).join('');
                    var note = result.TotalCount > result.Items.length
                        ? '<p class="sc-info">Showing the ' + result.Items.length + ' most recent of ' + result.TotalCount + ' failed items.</p>'
                        : '';
                    list.innerHTML = note + '<table class="sc-failed-table"><thead><tr>' +
                        '<th>Item</th><th>Reason</th><th>Attempts</th><th>Last attempt</th>' +
                        (showRetry ? '<th>Next retry</th>' : '') +
                        '</tr></thead><tbody>' + rows + '</tbody></table>';
                })
                .catch(function (err) {
                    console.error('StrmCompanion MediaInfo: failed items error', err);
                    list.innerHTML = '<span style="color:#cc4444;">Could not load failed items.</span>';
                });
        }

        function refreshMediaFailedIfOpen() {
            if (view.querySelector('#mediaFailedBody').style.display !== 'none') loadMediaFailed();
        }

        function startMediaScan() {
            runMediaScan('strmcompanion/mediainfo/scan');
        }

        function retryFailedItems() {
            runMediaScan('strmcompanion/mediainfo/failed/retry');
        }

        function showMediaProgress(activity, percent) {
            mediaLiveRendered = {};
            mediaResultsSeen  = 0;
            mediaStatsTick    = 0;
            view.querySelector('#mediaHistoryRows').innerHTML         = '';
            view.querySelector('#mediaHistorySection').style.display  = 'none';
            view.querySelectorAll('[data-mfilter]').forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-mfilter') === 'all'); });
            view.querySelector('#mediaScanControls').style.display    = 'none';
            view.querySelector('#mediaProgressSection').style.display = '';
            view.querySelector('#mediaResultsSection').style.display  = 'none';
            view.querySelector('#mediaStatusText').textContent        = activity;
            view.querySelector('#mediaProgressBar').style.width       = percent + '%';
        }

        // A full scan in progress. Auto-scan jobs must not hide the scan controls, and a job cancelled from this page
        // can still show as running for a moment.
        function findActiveMediaJob(jobs) {
            return (jobs || []).find(function (j) {
                return (j.Status === 'Running' || j.Status === 'Queued') && !j.IsAutoScan && j.JobId !== mediaCancelledJobId;
            });
        }

        function attachToMediaJob(job) {
            showMediaProgress(job.CurrentActivity || 'Resuming...', job.ProgressPercent || 0);
            mediaJobId = job.JobId;
            startMediaPoll();
            loadMediaStats();
        }

        // Scans also start from the schedule, Emby's task page or another browser, while this page stays open.
        function watchForMediaJob() {
            if (mediaJobId || document.hidden) return;
            apiGet('strmcompanion/mediainfo/jobs')
                .then(function (jobs) {
                    if (mediaJobId) return;
                    var active = findActiveMediaJob(jobs);
                    if (active) attachToMediaJob(active);
                })
                .catch(function () {});
        }

        function startMediaJobWatch() {
            stopMediaJobWatch();
            mediaJobWatch = setInterval(watchForMediaJob, 10000);
        }
        function stopMediaJobWatch() {
            if (mediaJobWatch) { clearInterval(mediaJobWatch); mediaJobWatch = null; }
        }

        function runMediaScan(startPath) {
            showMediaProgress('Starting...', 0);

            apiPost(startPath)
                .then(function (resp) { mediaJobId = resp.JobId; startMediaPoll(); })
                .catch(function (err) {
                    console.error('StrmCompanion MediaInfo: start scan error', err);
                    showMediaControls();
                });
        }

        function startMediaPoll() {
            stopMediaPoll();
            mediaPoll = setInterval(pollMediaJob, 2000);
        }
        function stopMediaPoll() {
            if (mediaPoll) { clearInterval(mediaPoll); mediaPoll = null; }
        }
        function updateMediaHistoryTable(job) {
            var results = job.EpisodeResults || {};
            var titles  = job.ItemTitles    || {};
            var tbody   = view.querySelector('#mediaHistoryRows');
            var section = view.querySelector('#mediaHistorySection');
            var scroll  = view.querySelector('#mediaHistoryScroll');
            var added   = false;

            Object.keys(results).forEach(function (id) {
                if (mediaLiveRendered[id]) return;
                mediaLiveRendered[id] = true;
                added = true;
                var msg   = results[id] || '';
                var title = titles[id]  || id;
                var isErr  = msg.toLowerCase().indexOf('error') === 0;
                var isNone = msg === 'No media info found';
                var badge  = isErr ? 'err' : isNone ? 'none' : 'green';
                var badgeCls = isErr ? 'sc-badge-err' : isNone ? 'sc-badge-none' : 'sc-badge-green';
                var tr = document.createElement('tr');
                tr.setAttribute('data-mbadge', badge);
                tr.innerHTML =
                    '<td>' + escapeHtml(title) + '</td>' +
                    '<td><span class="' + badgeCls + '">' + escapeHtml(msg) + '</span></td>';
                tbody.appendChild(tr);
            });

            if (added) {
                section.style.display = '';
                applyMediaHistoryFilter();
                scroll.scrollTop = scroll.scrollHeight;
            }
        }

        function applyMediaHistoryFilter() {
            var active = view.querySelector('[data-mfilter].active');
            var filter = active ? active.getAttribute('data-mfilter') : 'all';
            view.querySelectorAll('#mediaHistoryRows tr').forEach(function (tr) {
                var badge = tr.getAttribute('data-mbadge');
                tr.style.display = (filter === 'all' || badge === filter) ? '' : 'none';
            });
        }

        view.querySelectorAll('[data-mfilter]').forEach(function (btn) {
            btn.addEventListener('click', function () {
                view.querySelectorAll('[data-mfilter]').forEach(function (b) { b.classList.remove('active'); });
                btn.classList.add('active');
                applyMediaHistoryFilter();
            });
        });

        function pollMediaJob() {
            if (!mediaJobId) return;
            apiGet('strmcompanion/mediainfo/job/' + mediaJobId + '?Since=' + mediaResultsSeen)
                .then(function (job) {
                    mediaResultsSeen = job.ResultCount || 0;
                    view.querySelector('#mediaProgressBar').style.width = (job.ProgressPercent || 0) + '%';
                    view.querySelector('#mediaStatusText').textContent   = job.CurrentActivity || '';
                    updateMediaHistoryTable(job);
                    // Stats read the whole library, so about every 30 seconds is enough during a scan.
                    if (++mediaStatsTick % 15 === 0) loadMediaStats();
                    if (job.Status === 'Completed' || job.Status === 'Failed' || job.Status === 'Cancelled') {
                        stopMediaPoll();
                        // Cleared so the watch can pick up the next scan while these results are on screen.
                        mediaJobId = null;
                        showMediaResults(job);
                    }
                })
                .catch(function () { stopMediaPoll(); showMediaControls(); });
        }

        function showMediaResults(job) {
            view.querySelector('#mediaProgressSection').style.display = 'none';
            view.querySelector('#mediaResultsSection').style.display  = '';

            var titleEl   = view.querySelector('#mediaResultTitle');
            var summaryEl = view.querySelector('#mediaResultSummary');
            var count     = job.ResultCount || 0;

            if (job.Status === 'Completed') {
                titleEl.textContent = 'Scan complete';
                titleEl.style.color = '#52B54B';
                summaryEl.textContent = count + ' item(s) processed.';
            } else if (job.Status === 'Cancelled') {
                titleEl.textContent = 'Scan cancelled';
                titleEl.style.color = '#aaa';
                summaryEl.textContent = count > 0 ? count + ' item(s) processed before cancel.' : 'The scan was cancelled.';
            } else {
                titleEl.textContent = 'Scan failed';
                titleEl.style.color = '#cc0000';
                summaryEl.textContent = job.ErrorMessage || 'An error occurred.';
            }

            updateMediaHistoryTable(job);
            loadMediaStats();
            refreshMediaFailedIfOpen();
        }

        function showMediaControls() {
            view.querySelector('#mediaScanControls').style.display    = '';
            view.querySelector('#mediaProgressSection').style.display = 'none';
            view.querySelector('#mediaResultsSection').style.display  = 'none';
            mediaJobId = null;
            mediaResultsSeen = 0;
        }

        function loadMediaLastRun() {
            if (mediaJobId) return;
            if (Object.keys(mediaLiveRendered).length > 0) return;
            if (view.querySelector('#mediaResultsSection').style.display !== 'none') return;

            apiGet('strmcompanion/mediainfo/jobs')
                .then(function (jobs) {
                    var active = findActiveMediaJob(jobs);
                    if (active) {
                        attachToMediaJob(active);
                        return null;
                    }
                    var finished = (jobs || []).filter(function (j) {
                        return !j.IsAutoScan && (j.Status === 'Completed' || j.Status === 'Cancelled' || j.Status === 'Failed');
                    });
                    if (finished.length === 0) return null;
                    return apiGet('strmcompanion/mediainfo/job/' + finished[0].JobId);
                })
                .then(function (job) {
                    if (!job || !job.EpisodeResults) return;
                    updateMediaHistoryTable(job);
                    var titleEl   = view.querySelector('#mediaResultTitle');
                    var summaryEl = view.querySelector('#mediaResultSummary');
                    var count     = Object.keys(job.EpisodeResults).length;
                    if (job.Status === 'Completed') {
                        titleEl.textContent   = 'Scan complete';
                        titleEl.style.color   = '#52B54B';
                        summaryEl.textContent = count + ' item(s) processed.';
                    } else if (job.Status === 'Cancelled') {
                        titleEl.textContent   = 'Scan cancelled';
                        titleEl.style.color   = '#aaa';
                        summaryEl.textContent = count > 0 ? count + ' item(s) processed before cancel.' : 'The scan was cancelled.';
                    } else {
                        titleEl.textContent   = 'Scan failed';
                        titleEl.style.color   = '#cc0000';
                        summaryEl.textContent = job.ErrorMessage || 'An error occurred.';
                    }
                    view.querySelector('#mediaScanControls').style.display    = 'none';
                    view.querySelector('#mediaProgressSection').style.display = 'none';
                    view.querySelector('#mediaResultsSection').style.display  = '';
                })
                .catch(function () {});
        }

        view.querySelector('#btnStartScan').addEventListener('click', startMediaScan);
        view.querySelector('#btnRefreshStats').addEventListener('click', function () {
            loadMediaStats();
            refreshMediaFailedIfOpen();
        });
        view.querySelector('#btnRetryFailed').addEventListener('click', retryFailedItems);
        view.querySelector('#btnMediaCancel').addEventListener('click', function () {
            if (mediaJobId) {
                mediaCancelledJobId = mediaJobId;
                apiDelete('strmcompanion/mediainfo/job/' + mediaJobId);
            }
            stopMediaPoll();
            showMediaControls();
            loadMediaStats();
        });
        view.querySelector('#btnMediaReset').addEventListener('click', function () {
            showMediaControls();
            loadMediaStats();
        });

        // ============================================================= SETTINGS

        function wireExpand(headerId, bodyId, onOpen) {
            var hdr  = view.querySelector(headerId);
            var body = view.querySelector(bodyId);
            if (!hdr || !body) return;
            hdr.addEventListener('click', function () {
                var open = hdr.classList.toggle('sc-open');
                body.style.display = open ? '' : 'none';
                if (open && onOpen) onOpen();
            });
        }
        wireExpand('#introSettingsHeader', '#introSettingsBody', loadIntroSettings);
        wireExpand('#mediaSettingsHeader', '#mediaSettingsBody', loadMediaInfoSettings);
        wireExpand('#mergeSettingsHeader', '#mergeSettingsBody');
        wireExpand('#markersHeader', '#markersExpandBody');
        wireExpand('#fpDbHeader', '#fpDbBody', loadFingerprintDatabase);
        wireExpand('#mediaFailedHeader', '#mediaFailedBody', loadMediaFailed);

        function loadIntroSettings() {
            apiGet('strmcompanion/settings')
                .then(function (cfg) {
                    view.querySelector('#txtFingerprintPath').value    = cfg.FingerprintDataPath || '';
                    view.querySelector('#txtFfmpegPath').value         = cfg.FfmpegPathOverride || '';
                    view.querySelector('#numFingerprintMinutes').value  = cfg.FingerprintDurationMinutes;
                    view.querySelector('#numMinIntroLength').value      = cfg.MinimumIntroLengthSeconds;
                    view.querySelector('#numHamming').value             = cfg.HammingDistanceThreshold;
                    view.querySelector('#numMaxIntroLength').value      = cfg.MaximumIntroLengthSeconds != null ? cfg.MaximumIntroLengthSeconds : 300;
                    view.querySelector('#numMinEpisodeMatch').value     = cfg.MinEpisodeMatchPercent    != null ? cfg.MinEpisodeMatchPercent    : 40;
                    view.querySelector('#txtSilenceDb').value           = cfg.SilenceThresholdDb || '';
                    view.querySelector('#chkOverwriteMarkers').checked  = !!cfg.OverwriteExistingIntroMarkers;
                    var eff = view.querySelector('#lblEffectivePath');
                    if (eff) eff.textContent = 'Current path: ' + (cfg.EffectiveFingerprintPath || '(unknown)');
                })
                .catch(function (err) { console.error('StrmCompanion: intro settings load error', err); });
        }

        function loadMediaInfoSettings() {
            var warnEl = view.querySelector('#noLibrariesWarn');
            apiGet('strmcompanion/mediainfo/settings')
                .then(function (cfg) {
                    var hasLibs = cfg.MediaInfoAllLibraries || (cfg.MediaInfoLibraryIds && cfg.MediaInfoLibraryIds.length > 0);
                    if (warnEl) warnEl.style.display = hasLibs ? 'none' : '';

                    view.querySelector('#chkAllLibraries').checked = !!cfg.MediaInfoAllLibraries;
                    view.querySelector('#numConcurrency').value = cfg.MediaInfoConcurrency || 2;
                    view.querySelector('#chkAutoScan').checked  = !!cfg.MediaInfoAutoScan;
                    view.querySelector('#numFirstRetryDays').value  = cfg.MediaInfoFirstRetryDays  || 1;
                    view.querySelector('#numSecondRetryDays').value = cfg.MediaInfoSecondRetryDays || 3;
                    view.querySelector('#numLaterRetryDays').value  = cfg.MediaInfoLaterRetryDays  || 7;
                    view.querySelector('#chkRetryDelay').checked = cfg.MediaInfoRetryDelayEnabled === true;
                    applyRetryDelay();
                    var ids = (cfg.MediaInfoLibraryIds || '').split(',')
                        .map(function (s) { return s.trim(); }).filter(Boolean);
                    renderLibraries(ids);
                })
                .catch(function (err) { console.error('StrmCompanion: media info settings load error', err); });
        }

        function renderLibraries(selectedIds) {
            var container = view.querySelector('#libraryList');
            apiGet('strmcompanion/mediainfo/libraries')
                .then(function (libraries) {
                    container.innerHTML = '';
                    if (!libraries || libraries.length === 0) {
                        container.innerHTML = '<span style="color:#aaa;font-size:13px;">No libraries found.</span>';
                        return;
                    }
                    libraries.forEach(function (lib) {
                        var label = document.createElement('label');
                        label.className = 'sc-library-item';
                        var cb = document.createElement('input');
                        cb.type    = 'checkbox';
                        cb.value   = String(lib.Id);
                        cb.checked = selectedIds.indexOf(String(lib.Id)) !== -1;
                        var span = document.createElement('span');
                        span.textContent = lib.Name + (lib.CollectionType ? ' (' + lib.CollectionType + ')' : '');
                        label.appendChild(cb);
                        label.appendChild(span);
                        container.appendChild(label);
                    });
                    applyAllLibraries();
                })
                .catch(function () {
                    container.innerHTML = '<span style="color:#cc4444;font-size:13px;">Failed to load libraries.</span>';
                });
        }

        // The retry days only matter while waiting is on, so they are locked otherwise. Their values are kept.
        function applyRetryDelay() {
            var on = view.querySelector('#chkRetryDelay').checked;
            ['#numFirstRetryDays', '#numSecondRetryDays', '#numLaterRetryDays'].forEach(function (id) {
                view.querySelector(id).disabled = !on;
            });
            view.querySelector('#retryDelaySettings').style.opacity = on ? '' : '0.6';
        }

        // While "All libraries" is on, every library shows as ticked and locked.
        // The manual selection is kept so it comes back when the option is turned off.
        function applyAllLibraries() {
            var all  = view.querySelector('#chkAllLibraries').checked;
            var list = view.querySelector('#libraryList');
            list.querySelectorAll('input[type=checkbox]').forEach(function (cb) {
                if (all && !cb.disabled) {
                    cb.dataset.manualChecked = cb.checked ? '1' : '';
                    cb.checked = true;
                } else if (!all && cb.disabled) {
                    cb.checked = cb.dataset.manualChecked === '1';
                }
                cb.disabled = all;
            });
            list.style.opacity = all ? '0.6' : '';
        }

        function saveIntroSettings() {
            var body = {
                FingerprintDataPath:           view.querySelector('#txtFingerprintPath').value.trim(),
                FfmpegPathOverride:             view.querySelector('#txtFfmpegPath').value.trim(),
                FingerprintDurationMinutes:     parseInt(view.querySelector('#numFingerprintMinutes').value, 10),
                MinimumIntroLengthSeconds:      parseInt(view.querySelector('#numMinIntroLength').value, 10),
                HammingDistanceThreshold:       parseInt(view.querySelector('#numHamming').value, 10),
                MaximumIntroLengthSeconds:      parseInt(view.querySelector('#numMaxIntroLength').value, 10),
                MinEpisodeMatchPercent:         parseInt(view.querySelector('#numMinEpisodeMatch').value, 10),
                SilenceThresholdDb:             view.querySelector('#txtSilenceDb').value.trim(),
                SilenceDurationSeconds:         0.5,
                OverwriteExistingIntroMarkers:  view.querySelector('#chkOverwriteMarkers').checked
            };
            apiPost('strmcompanion/settings', body)
                .then(function (cfg) {
                    var eff = view.querySelector('#lblEffectivePath');
                    if (eff && cfg) eff.textContent = 'Current path: ' + (cfg.EffectiveFingerprintPath || '(unknown)');
                    var msg = view.querySelector('#introSettingsSavedMsg');
                    msg.style.display = '';
                    setTimeout(function () { msg.style.display = 'none'; }, 2500);
                })
                .catch(function (err) {
                    console.error('StrmCompanion: save intro settings error', err);
                    window.Dashboard.alert('Could not save settings.');
                });
        }

        function saveMediaSettings() {
            var allLibraries = view.querySelector('#chkAllLibraries').checked;
            var checkboxes = view.querySelectorAll('#libraryList input[type=checkbox]');
            var selectedIds = Array.prototype.slice.call(checkboxes)
                .filter(function (cb) { return cb.disabled ? cb.dataset.manualChecked === '1' : cb.checked; })
                .map(function (cb) { return cb.value; })
                .join(',');
            var body = {
                MediaInfoLibraryIds:  selectedIds,
                MediaInfoAllLibraries: allLibraries,
                MediaInfoConcurrency: parseInt(view.querySelector('#numConcurrency').value, 10) || 2,
                MediaInfoAutoScan:    view.querySelector('#chkAutoScan').checked,
                MediaInfoFirstRetryDays:  parseInt(view.querySelector('#numFirstRetryDays').value, 10)  || 1,
                MediaInfoSecondRetryDays: parseInt(view.querySelector('#numSecondRetryDays').value, 10) || 3,
                MediaInfoLaterRetryDays:  parseInt(view.querySelector('#numLaterRetryDays').value, 10)  || 7,
                MediaInfoRetryDelayEnabled: view.querySelector('#chkRetryDelay').checked
            };
            apiPost('strmcompanion/mediainfo/settings', body)
                .then(function (saved) {
                    // Show the values the server actually stored, since it limits them to its allowed range.
                    if (saved) {
                        view.querySelector('#numFirstRetryDays').value  = saved.MediaInfoFirstRetryDays;
                        view.querySelector('#numSecondRetryDays').value = saved.MediaInfoSecondRetryDays;
                        view.querySelector('#numLaterRetryDays').value  = saved.MediaInfoLaterRetryDays;
                    }
                    refreshMediaFailedIfOpen();
                    var warnEl = view.querySelector('#noLibrariesWarn');
                    if (warnEl) warnEl.style.display = (allLibraries || selectedIds) ? 'none' : '';
                    var msg = view.querySelector('#mediaSettingsSavedMsg');
                    msg.style.display = '';
                    setTimeout(function () { msg.style.display = 'none'; }, 2500);
                })
                .catch(function (err) {
                    console.error('StrmCompanion: save media settings error', err);
                    window.Dashboard.alert('Could not save settings.');
                });
        }

        view.querySelector('#btnSaveIntroSettings').addEventListener('click', saveIntroSettings);
        view.querySelector('#btnSaveMediaSettings').addEventListener('click', saveMediaSettings);
        view.querySelector('#chkAllLibraries').addEventListener('change', applyAllLibraries);
        view.querySelector('#chkRetryDelay').addEventListener('change', applyRetryDelay);

        // ============================================================= MERGE VERSION

        function loadMergeLastRun() {
            apiGet('strmcompanion/mergeversion/jobs')
                .then(function (jobs) {
                    // Reconnect to a running or queued job
                    var running = (jobs || []).find(function (j) { return j.Status === 'Running' || j.Status === 'Queued'; });
                    if (running && !mergeJobId && Object.keys(mergeLiveRendered).length === 0) {
                        mergeJobId = running.JobId;
                        view.querySelector('#mergeControls').style.display        = 'none';
                        view.querySelector('#mergeResultsSection').style.display  = 'none';
                        view.querySelector('#mergeProgressSection').style.display = '';
                        view.querySelector('#mergeStatusText').textContent        = running.CurrentActivity || 'Resuming...';
                        view.querySelector('#mergeProgressBar').style.width       = (running.ProgressPercent || 0) + '%';
                        startMergePoll();
                        return;
                    }

                    var finished = (jobs || []).filter(function (j) {
                        return j.Status === 'Completed' || j.Status === 'Cancelled' || j.Status === 'Failed';
                    });
                    if (finished.length === 0) return;

                    var job     = finished[0];
                    var results = job.EpisodeResults || {};
                    var keys    = Object.keys(results);
                    var found   = keys.length;
                    var merged  = keys.filter(function (k) { return (results[k] || '').indexOf('Merged') === 0; }).length;
                    var failed  = keys.filter(function (k) { return (results[k] || '').toLowerCase().indexOf('error') === 0; }).length;

                    view.querySelector('#mergeStatFound').textContent  = found;
                    view.querySelector('#mergeStatMerged').textContent = merged;

                    var failEl = view.querySelector('#mergeStatFailed');
                    failEl.textContent = failed;
                    failEl.classList.toggle('has-pending', failed > 0);

                    var ts = job.CompletedAt || job.StartedAt;
                    var d  = ts ? new Date(ts) : null;
                    var dateStr = d ? d.toLocaleDateString() + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
                    var statusLabel = job.Status === 'Completed' ? 'Completed' : job.Status === 'Cancelled' ? 'Cancelled' : 'Failed';
                    view.querySelector('#mergeLastRunTime').textContent = dateStr ? dateStr + ' — ' + statusLabel : statusLabel;

                    view.querySelector('#mergeLastRun').style.display = '';

                    if (!mergeJobId && Object.keys(mergeLiveRendered).length === 0
                            && view.querySelector('#mergeResultsSection').style.display === 'none') {
                        restoreMergeResults(job.JobId);
                    }
                })
                .catch(function () {});
        }

        function restoreMergeResults(jobId) {
            apiGet('strmcompanion/mergeversion/job/' + jobId)
                .then(function (fullJob) {
                    if (!fullJob) return;
                    var titleEl   = view.querySelector('#mergeResultTitle');
                    var summaryEl = view.querySelector('#mergeResultSummary');
                    var tbody     = view.querySelector('#mergeResultRows');
                    var results   = fullJob.EpisodeResults || {};
                    var keys      = Object.keys(results);
                    var merged    = keys.filter(function (k) { return (results[k] || '').indexOf('Merged') === 0; }).length;
                    var failed    = keys.filter(function (k) { return (results[k] || '').toLowerCase().indexOf('error') === 0; }).length;

                    if (fullJob.Status === 'Completed') {
                        titleEl.textContent   = 'Merge complete';
                        titleEl.style.color   = '#52B54B';
                        summaryEl.textContent = keys.length === 0
                            ? 'No duplicates found — nothing to merge.'
                            : merged + ' item(s) merged' + (failed > 0 ? ', ' + failed + ' failed.' : '.');
                    } else if (fullJob.Status === 'Cancelled') {
                        titleEl.textContent   = 'Merge cancelled';
                        titleEl.style.color   = '#aaa';
                        summaryEl.textContent = merged > 0 ? merged + ' item(s) merged before cancel.' : 'Cancelled before any merges.';
                    } else {
                        titleEl.textContent   = 'Merge failed';
                        titleEl.style.color   = '#cc0000';
                        summaryEl.textContent = fullJob.ErrorMessage || 'An error occurred.';
                    }

                    var titles = fullJob.ItemTitles || {};
                    tbody.innerHTML = '';
                    keys.forEach(function (id) {
                        var msg     = results[id] || '';
                        var isError = msg.toLowerCase().indexOf('error') === 0;
                        var title   = titles[id] || id;
                        var tr = document.createElement('tr');
                        tr.innerHTML =
                            '<td>' + escapeHtml(title) + '</td>' +
                            '<td><span class="' + (isError ? 'sc-badge-err' : 'sc-badge-green') + '">' + escapeHtml(msg) + '</span></td>';
                        tbody.appendChild(tr);
                    });

                    view.querySelector('#mergeControls').style.display        = 'none';
                    view.querySelector('#mergeProgressSection').style.display = 'none';
                    view.querySelector('#mergeResultsSection').style.display  = '';
                })
                .catch(function () {});
        }

        function loadMergeSettings() {
            loadMergeLastRun();
            apiGet('strmcompanion/mergeversion/settings')
                .then(function (cfg) {
                    view.querySelector('#selectMergeMoviesScope').value  = cfg.MergeMoviesScope || 'Disabled';
                    view.querySelector('#selectMergeSeriesScope').value  = cfg.MergeSeriesScope || 'Disabled';
                    view.querySelector('#chkMergeAutoDetect').checked    = !!cfg.MergeAutoDetect;
                })
                .catch(function (err) {
                    console.error('StrmCompanion MergeVersion: load error', err);
                });
        }

        function saveMergeSettings() {
            var body = {
                MergeMoviesScope: view.querySelector('#selectMergeMoviesScope').value,
                MergeSeriesScope: view.querySelector('#selectMergeSeriesScope').value,
                MergeAutoDetect:  view.querySelector('#chkMergeAutoDetect').checked
            };
            apiPost('strmcompanion/mergeversion/settings', body)
                .then(function () {
                    var msg = view.querySelector('#mergeSavedMsg');
                    msg.style.display = '';
                    setTimeout(function () { msg.style.display = 'none'; }, 2500);
                })
                .catch(function (err) {
                    console.error('StrmCompanion MergeVersion: save error', err);
                    window.Dashboard.alert('Could not save settings.');
                });
        }

        function startMerge() {
            mergeLiveRendered = {};
            view.querySelector('#mergeScanLiveRows').innerHTML        = '';
            view.querySelector('#mergeScanLiveWrap').style.display    = 'none';
            view.querySelector('#mergeControls').style.display        = 'none';
            view.querySelector('#mergeProgressSection').style.display = '';
            view.querySelector('#mergeResultsSection').style.display  = 'none';
            view.querySelector('#mergeStatusText').textContent        = 'Starting...';
            view.querySelector('#mergeProgressBar').style.width       = '0%';

            apiPost('strmcompanion/mergeversion/run')
                .then(function (resp) {
                    mergeJobId = resp.JobId;
                    startMergePoll();
                })
                .catch(function (err) {
                    console.error('StrmCompanion MergeVersion: start error', err);
                    showMergeControls();
                });
        }

        function startMergePoll() {
            stopMergePoll();
            mergePoll = setInterval(pollMergeJob, 2000);
        }

        function stopMergePoll() {
            if (mergePoll) { clearInterval(mergePoll); mergePoll = null; }
        }

        function updateMergeLiveTable(job) {
            var results = job.EpisodeResults || {};
            var titles  = job.ItemTitles    || {};
            var tbody   = view.querySelector('#mergeScanLiveRows');
            var wrap    = view.querySelector('#mergeScanLiveWrap');
            var added   = false;

            Object.keys(results).forEach(function (id) {
                if (mergeLiveRendered[id]) return;
                mergeLiveRendered[id] = true;
                added = true;
                var msg   = results[id] || '';
                var title = titles[id]  || id;
                var isErr = msg.toLowerCase().indexOf('error') === 0;
                var badgeCls = isErr ? 'sc-badge-err' : 'sc-badge-green';
                var tr = document.createElement('tr');
                tr.innerHTML =
                    '<td>' + escapeHtml(title) + '</td>' +
                    '<td><span class="' + badgeCls + '">' + escapeHtml(msg) + '</span></td>';
                tbody.appendChild(tr);
            });

            if (added) {
                wrap.style.display = '';
                wrap.querySelector('div').scrollTop = wrap.querySelector('div').scrollHeight;
            }
        }

        function pollMergeJob() {
            if (!mergeJobId) return;
            apiGet('strmcompanion/mergeversion/job/' + mergeJobId)
                .then(function (job) {
                    view.querySelector('#mergeProgressBar').style.width = (job.ProgressPercent || 0) + '%';
                    view.querySelector('#mergeStatusText').textContent   = job.CurrentActivity || '';
                    updateMergeLiveTable(job);
                    if (job.Status === 'Completed' || job.Status === 'Failed' || job.Status === 'Cancelled') {
                        stopMergePoll();
                        showMergeResults(job);
                    }
                })
                .catch(function () { stopMergePoll(); showMergeControls(); });
        }

        function showMergeResults(job) {
            view.querySelector('#mergeProgressSection').style.display = 'none';
            view.querySelector('#mergeResultsSection').style.display  = '';

            var titleEl   = view.querySelector('#mergeResultTitle');
            var summaryEl = view.querySelector('#mergeResultSummary');
            var tbody     = view.querySelector('#mergeResultRows');
            var results   = job.EpisodeResults || {};
            var keys      = Object.keys(results);
            var merged    = keys.filter(function (k) { return (results[k] || '').indexOf('Merged') === 0; }).length;
            var failed    = keys.filter(function (k) { return (results[k] || '').toLowerCase().indexOf('error') === 0; }).length;

            if (job.Status === 'Completed') {
                titleEl.textContent   = 'Merge complete';
                titleEl.style.color   = '#52B54B';
                if (keys.length === 0) {
                    summaryEl.textContent = 'No duplicates found — nothing to merge.';
                } else {
                    summaryEl.textContent = merged + ' item(s) merged' + (failed > 0 ? ', ' + failed + ' failed.' : '.');
                }
            } else if (job.Status === 'Cancelled') {
                titleEl.textContent   = 'Merge cancelled';
                titleEl.style.color   = '#aaa';
                summaryEl.textContent = merged > 0 ? merged + ' item(s) merged before cancel.' : 'Cancelled before any merges.';
            } else {
                titleEl.textContent   = 'Merge failed';
                titleEl.style.color   = '#cc0000';
                summaryEl.textContent = job.ErrorMessage || 'An error occurred.';
            }

            var titles = job.ItemTitles || {};
            tbody.innerHTML = '';
            keys.forEach(function (id) {
                var msg     = results[id] || '';
                var isError = msg.toLowerCase().indexOf('error') === 0;
                var title   = titles[id] || id;
                var tr = document.createElement('tr');
                tr.innerHTML =
                    '<td>' + escapeHtml(title) + '</td>' +
                    '<td><span class="' + (isError ? 'sc-badge-err' : 'sc-badge-green') + '">' + escapeHtml(msg) + '</span></td>';
                tbody.appendChild(tr);
            });

            // Refresh the last-run stats card immediately
            loadMergeLastRun();
        }

        function showMergeControls() {
            view.querySelector('#mergeControls').style.display        = '';
            view.querySelector('#mergeProgressSection').style.display = 'none';
            view.querySelector('#mergeResultsSection').style.display  = 'none';
            mergeJobId = null;
        }

        view.querySelector('#btnSaveMergeSettings').addEventListener('click', saveMergeSettings);
        view.querySelector('#btnRunMerge').addEventListener('click', startMerge);

        view.querySelector('#btnMergeCancel').addEventListener('click', function () {
            if (mergeJobId) apiDelete('strmcompanion/mergeversion/job/' + mergeJobId);
            stopMergePoll();
            showMergeControls();
        });

        view.querySelector('#btnMergeReset').addEventListener('click', showMergeControls);

        // ============================================================= SPLIT VERSION

        function pickSplitSeries(id, name) {
            view.querySelector('#selectedSplitSeriesId').value = id;
            view.querySelector('#selectedSplitSeriesName').value = name;
            loadSplitSeasons(id);
            view.querySelector('#btnRunSplit').disabled = false;
        }

        function clearSplitSeriesSelection() {
            view.querySelector('#selectedSplitSeriesId').value = '';
            view.querySelector('#selectedSplitSeriesName').value = '';
            var sel = view.querySelector('#selectSplitSeason');
            sel.innerHTML = '<option value="">- Select a series first -</option>';
            sel.disabled = true;
            view.querySelector('#btnRunSplit').disabled = true;
        }

        function loadSplitSeasons(seriesId) {
            var selSeason = view.querySelector('#selectSplitSeason');
            selSeason.disabled = true;
            selSeason.innerHTML = '<option value="">- Loading seasons... -</option>';

            apiGet('strmcompanion/series/' + seriesId + '/seasons')
                .then(function (seasons) {
                    selSeason.innerHTML = '<option value="">All seasons</option>';
                    (seasons || []).forEach(function (s) {
                        var opt = document.createElement('option');
                        opt.value = s.Id;
                        opt.textContent = s.Name;
                        selSeason.appendChild(opt);
                    });
                    selSeason.disabled = false;
                })
                .catch(function (err) {
                    console.error('StrmCompanion: split seasons error', err);
                    selSeason.innerHTML = '<option value="">Error loading seasons</option>';
                });
        }

        function pickSplitMovie(id, name) {
            view.querySelector('#selectedSplitMovieId').value = id;
            view.querySelector('#selectedSplitMovieName').value = name;
            view.querySelector('#btnRunSplit').disabled = false;
        }

        function clearSplitMovieSelection() {
            view.querySelector('#selectedSplitMovieId').value = '';
            view.querySelector('#selectedSplitMovieName').value = '';
            view.querySelector('#btnRunSplit').disabled = true;
        }

        var splitAllScopes = {
            'all-movies': { scope: 'movies', label: 'ALL movies' },
            'all-series': { scope: 'series', label: 'ALL series' },
            'all':        { scope: 'all',    label: 'ALL movies and series' }
        };

        function startSplit() {
            var type    = view.querySelector('#selectSplitType').value;
            var isMovie = type === 'movie';
            var allScope = splitAllScopes[type];
            var endpoint, body;

            if (allScope) {
                if (!confirm('Are you sure? This will split alternate versions of ' + allScope.label +
                        ' in every library back into separate items.')) return;
                endpoint = 'strmcompanion/splitversion/runall';
                body = { Scope: allScope.scope };
            } else if (isMovie) {
                var movieId = view.querySelector('#selectedSplitMovieId').value;
                if (!movieId) return;
                endpoint = 'strmcompanion/splitversion/runmovie';
                body = { MovieId: parseInt(movieId, 10) };
            } else {
                var seriesId = view.querySelector('#selectedSplitSeriesId').value;
                if (!seriesId) return;
                var seasonId = view.querySelector('#selectSplitSeason').value;
                endpoint = 'strmcompanion/splitversion/run';
                body = {
                    SeriesId: parseInt(seriesId, 10),
                    SeasonId: seasonId ? parseInt(seasonId, 10) : null
                };
            }

            splitLiveRendered = {};
            view.querySelector('#splitScanLiveRows').innerHTML        = '';
            view.querySelector('#splitScanLiveWrap').style.display    = 'none';
            view.querySelector('#splitControls').style.display        = 'none';
            view.querySelector('#splitProgressSection').style.display = '';
            view.querySelector('#splitResultsSection').style.display  = 'none';
            view.querySelector('#splitStatusText').textContent        = 'Starting...';
            view.querySelector('#splitProgressBar').style.width       = '0%';

            apiPost(endpoint, body)
                .then(function (resp) {
                    splitJobId = resp.JobId;
                    startSplitPoll();
                })
                .catch(function (err) {
                    console.error('StrmCompanion SplitVersion: start error', err);
                    showSplitControls();
                });
        }

        function startSplitPoll() {
            stopSplitPoll();
            splitPoll = setInterval(pollSplitJob, 2000);
        }

        function stopSplitPoll() {
            if (splitPoll) { clearInterval(splitPoll); splitPoll = null; }
        }

        function updateSplitLiveTable(job) {
            var results = job.EpisodeResults || {};
            var titles  = job.ItemTitles    || {};
            var tbody   = view.querySelector('#splitScanLiveRows');
            var wrap    = view.querySelector('#splitScanLiveWrap');
            var added   = false;

            Object.keys(results).forEach(function (id) {
                if (splitLiveRendered[id]) return;
                splitLiveRendered[id] = true;
                added = true;
                var msg   = results[id] || '';
                var title = titles[id]  || id;
                var isErr = msg.toLowerCase().indexOf('error') === 0;
                var badgeCls = isErr ? 'sc-badge-err' : 'sc-badge-green';
                var tr = document.createElement('tr');
                tr.innerHTML =
                    '<td>' + escapeHtml(title) + '</td>' +
                    '<td><span class="' + badgeCls + '">' + escapeHtml(msg) + '</span></td>';
                tbody.appendChild(tr);
            });

            if (added) {
                wrap.style.display = '';
                wrap.querySelector('div').scrollTop = wrap.querySelector('div').scrollHeight;
            }
        }

        function pollSplitJob() {
            if (!splitJobId) return;
            apiGet('strmcompanion/splitversion/job/' + splitJobId)
                .then(function (job) {
                    view.querySelector('#splitProgressBar').style.width = (job.ProgressPercent || 0) + '%';
                    view.querySelector('#splitStatusText').textContent   = job.CurrentActivity || '';
                    updateSplitLiveTable(job);
                    if (job.Status === 'Completed' || job.Status === 'Failed' || job.Status === 'Cancelled') {
                        stopSplitPoll();
                        showSplitResults(job);
                    }
                })
                .catch(function () { stopSplitPoll(); showSplitControls(); });
        }

        function showSplitResults(job) {
            view.querySelector('#splitProgressSection').style.display = 'none';
            view.querySelector('#splitResultsSection').style.display  = '';

            var titleEl   = view.querySelector('#splitResultTitle');
            var summaryEl = view.querySelector('#splitResultSummary');
            var tbody     = view.querySelector('#splitResultRows');
            var results   = job.EpisodeResults || {};
            var keys      = Object.keys(results);
            var split     = keys.filter(function (k) { return (results[k] || '').indexOf('Split') === 0; }).length;
            var failed    = keys.filter(function (k) { return (results[k] || '').toLowerCase().indexOf('error') === 0; }).length;

            if (job.Status === 'Completed') {
                titleEl.textContent   = 'Split complete';
                titleEl.style.color   = '#52B54B';
                if (keys.length === 0) {
                    summaryEl.textContent = 'No alternate versions found — nothing to split.';
                } else {
                    summaryEl.textContent = split + ' item(s) split' + (failed > 0 ? ', ' + failed + ' failed.' : '.');
                }
            } else if (job.Status === 'Cancelled') {
                titleEl.textContent   = 'Split cancelled';
                titleEl.style.color   = '#aaa';
                summaryEl.textContent = split > 0 ? split + ' item(s) split before cancel.' : 'Cancelled before any splits.';
            } else {
                titleEl.textContent   = 'Split failed';
                titleEl.style.color   = '#cc0000';
                summaryEl.textContent = job.ErrorMessage || 'An error occurred.';
            }

            var titles = job.ItemTitles || {};
            tbody.innerHTML = '';
            keys.forEach(function (id) {
                var msg     = results[id] || '';
                var isError = msg.toLowerCase().indexOf('error') === 0;
                var title   = titles[id] || id;
                var tr = document.createElement('tr');
                tr.innerHTML =
                    '<td>' + escapeHtml(title) + '</td>' +
                    '<td><span class="' + (isError ? 'sc-badge-err' : 'sc-badge-green') + '">' + escapeHtml(msg) + '</span></td>';
                tbody.appendChild(tr);
            });
        }

        function showSplitControls() {
            view.querySelector('#splitControls').style.display        = '';
            view.querySelector('#splitProgressSection').style.display = 'none';
            view.querySelector('#splitResultsSection').style.display  = 'none';
            splitJobId = null;
        }

        wireAutocomplete('#splitSeriesSearch', '#splitSeriesDropdown',
            function () { return allSeries; }, pickSplitSeries, clearSplitSeriesSelection);

        wireAutocomplete('#splitMovieSearch', '#splitMovieDropdown',
            function () { return allMovies; }, pickSplitMovie, clearSplitMovieSelection);

        view.querySelector('#selectSplitType').addEventListener('change', function () {
            var isMovie = this.value === 'movie';
            var isAll   = !!splitAllScopes[this.value];
            if (isMovie) loadMovies();
            view.querySelector('#splitSeriesPickerRow').style.display = (isMovie || isAll) ? 'none' : 'flex';
            view.querySelector('#splitMoviePickerRow').style.display  = isMovie ? 'flex' : 'none';
            view.querySelector('#btnRunSplit').disabled = isAll ? false : isMovie
                ? !view.querySelector('#selectedSplitMovieId').value
                : !view.querySelector('#selectedSplitSeriesId').value;
        });

        view.querySelector('#btnRunSplit').addEventListener('click', startSplit);

        view.querySelector('#btnSplitCancel').addEventListener('click', function () {
            if (splitJobId) apiDelete('strmcompanion/splitversion/job/' + splitJobId);
            stopSplitPoll();
            showSplitControls();
        });

        view.querySelector('#btnSplitReset').addEventListener('click', showSplitControls);

        // ============================================================= FOOTER
        function applyPluginTheme() {
            var candidates = ['.skinHeader', '.mainDrawer', '.contentScrollSlider', 'body'];
            var bg = null;
            for (var i = 0; i < candidates.length; i++) {
                var el = document.querySelector(candidates[i]);
                if (!el) continue;
                var c = getComputedStyle(el).backgroundColor;
                if (c && c !== 'transparent' && c !== 'rgba(0, 0, 0, 0)') { bg = c; break; }
            }
            var isDark = true;
            if (bg) {
                var m = bg.match(/\d+/g);
                if (m) isDark = (parseInt(m[0]) * 0.299 + parseInt(m[1]) * 0.587 + parseInt(m[2]) * 0.114) < 128;
            }
            var root = document.documentElement;
            if (isDark) {
                root.style.setProperty('--plugin-popup-bg',     '#2a2a2a');
                root.style.setProperty('--plugin-popup-bg2',    '#333333');
                root.style.setProperty('--plugin-popup-color',  '#e8e8e8');
                root.style.setProperty('--plugin-popup-muted',  '#aaaaaa');
                root.style.setProperty('--plugin-popup-border', 'rgba(255,255,255,0.12)');
                root.style.setProperty('--plugin-popup-hover',  'rgba(255,255,255,0.08)');
                root.style.setProperty('--plugin-popup-badge',  'rgba(255,255,255,0.1)');
                root.style.setProperty('--plugin-input-border', 'rgba(255,255,255,0.2)');
                root.style.setProperty('--plugin-input-bg',     'rgba(255,255,255,0.08)');
                root.style.setProperty('--plugin-footer-bg',    '#181818');
                root.dataset.pluginTheme = 'dark';
            } else {
                root.style.setProperty('--plugin-popup-bg',     '#f2f2f2');
                root.style.setProperty('--plugin-popup-bg2',    '#e0e0e0');
                root.style.setProperty('--plugin-popup-color',  '#1a1a1a');
                root.style.setProperty('--plugin-popup-muted',  '#555555');
                root.style.setProperty('--plugin-popup-border', 'rgba(0,0,0,0.15)');
                root.style.setProperty('--plugin-popup-hover',  'rgba(0,0,0,0.08)');
                root.style.setProperty('--plugin-popup-badge',  'rgba(0,0,0,0.1)');
                root.style.setProperty('--plugin-input-border', 'rgba(0,0,0,0.28)');
                root.style.setProperty('--plugin-input-bg',     'rgba(0,0,0,0.04)');
                root.style.setProperty('--plugin-footer-bg',    '#c5cad1');
                root.dataset.pluginTheme = 'light';
            }
            var drawer = document.querySelector('.mainDrawer');
            var drawerRight = drawer ? drawer.getBoundingClientRect().right : 0;
            var footerLeft = (drawerRight > 0 && drawerRight < window.innerWidth * 0.5) ? drawerRight : 0;
            root.style.setProperty('--plugin-footer-left', footerLeft + 'px');
        }

        var pluginVersion = '';
        var GITHUB_NEW_ISSUE_URL = 'https://github.com/soderlund91/StrmCompanion/issues/new';

        // Points the "Open issue on GitHub" link at a new issue prefilled with a report template
        // and the plugin/server versions.
        function updateBugReportLink() {
            var link = view.querySelector('#lnkBugNewIssue');
            if (!link) return;

            function apply(serverVersion) {
                var body = [
                    '### What happened?',
                    '',
                    '',
                    '### What did you expect to happen?',
                    '',
                    '',
                    '### Steps to reproduce',
                    '1. ',
                    '',
                    '### Relevant log lines',
                    '```',
                    '',
                    '```',
                    '',
                    '### Environment',
                    '- StrmCompanion: ' + (pluginVersion ? 'v' + pluginVersion : 'unknown'),
                    '- Emby Server: ' + (serverVersion || 'unknown'),
                    '- Browser: ' + navigator.userAgent
                ].join('\n');
                link.href = GITHUB_NEW_ISSUE_URL +
                    '?labels=bug&body=' + encodeURIComponent(body);
            }

            apply('');
            try {
                ApiClient.getSystemInfo()
                    .then(function (info) { apply(info && info.Version); })
                    .catch(function () {});
            } catch (e) { /* keep the link without the server version */ }
        }

        function initFooter() {
            applyPluginTheme();

            apiGet('strmcompanion/version')
                .then(function (result) {
                    var ver = result.Version || '';
                    pluginVersion = ver;
                    var footerVer = document.getElementById('footerVersionText');
                    if (footerVer && ver) {
                        var releaseUrl = 'https://github.com/soderlund91/StrmCompanion/releases/tag/v' + ver;
                        footerVer.innerHTML = '<a href="' + releaseUrl + '" target="_blank" style="color:inherit;text-decoration:none;">v' + ver + '</a>';
                    }
                    var homeVer = view.querySelector('#homeVersion');
                    if (homeVer && ver) homeVer.textContent = 'v' + ver;
                    if (!ver) return;

                    fetch('https://api.github.com/repos/soderlund91/StrmCompanion/releases/latest')
                        .then(function (r) { return r.json(); })
                        .then(function (release) {
                            var latestTag = (release.tag_name || '').replace(/^v/i, '');
                            if (!latestTag) return;
                            var a = latestTag.split('.').map(Number);
                            var b = ver.split('.').map(Number);
                            var isNewer = false;
                            for (var i = 0; i < Math.max(a.length, b.length); i++) {
                                if ((a[i] || 0) > (b[i] || 0)) { isNewer = true; break; }
                                if ((a[i] || 0) < (b[i] || 0)) break;
                            }
                            if (isNewer) {
                                var footerUpdate = document.getElementById('footerUpdateInfo');
                                if (footerUpdate) {
                                    footerUpdate.innerHTML = '<a href="' + release.html_url + '" target="_blank" class="footer-update-link">Update available: v' + latestTag + '</a>';
                                    var footerUpdateSep = document.getElementById('footerUpdateSep');
                                    if (footerUpdateSep) footerUpdateSep.style.display = '';
                                }
                            }
                        })
                        .catch(function () {});
                })
                .catch(function () {});
        }

        // ============================================================= VIEWSHOW / VIEWHIDE
        view.addEventListener('viewshow', function () {
            initFooter();

            if (!modalListenersAttached) {
                modalListenersAttached = true;

                var helpOverlay = view.querySelector('#helpModalOverlay');
                var bugOverlay  = view.querySelector('#bugReportModalOverlay');

                view.querySelector('#btnOpenHelp').addEventListener('click', function () { helpOverlay.classList.add('modal-visible'); });
                view.querySelector('#btnCloseHelp').addEventListener('click', function () { helpOverlay.classList.remove('modal-visible'); });
                helpOverlay.addEventListener('click', function (e) { if (e.target === helpOverlay) helpOverlay.classList.remove('modal-visible'); });

                helpOverlay.querySelectorAll('.help-nav-btn').forEach(function (btn) {
                    btn.addEventListener('click', function () {
                        var target = btn.getAttribute('data-help');
                        helpOverlay.querySelectorAll('.help-nav-btn').forEach(function (b) { b.classList.remove('active'); });
                        helpOverlay.querySelectorAll('.help-page').forEach(function (p) { p.classList.remove('active'); });
                        btn.classList.add('active');
                        var page = helpOverlay.querySelector('#helpPage' + target.charAt(0).toUpperCase() + target.slice(1));
                        if (page) page.classList.add('active');
                    });
                });

                view.querySelector('#btnOpenBugReport').addEventListener('click', function () {
                    updateBugReportLink();
                    bugOverlay.classList.add('modal-visible');
                });
                view.querySelector('#btnCloseBugReport').addEventListener('click', function () { bugOverlay.classList.remove('modal-visible'); });
                bugOverlay.addEventListener('click', function (e) { if (e.target === bugOverlay) bugOverlay.classList.remove('modal-visible'); });

                // Home card "Open" buttons — simulate tab click
                view.querySelector('#scMainHome').addEventListener('click', function (e) {
                    var btn = e.target.closest('[data-sc-go]');
                    if (!btn) return;
                    var target = btn.getAttribute('data-sc-go');
                    var tabBtn = view.querySelector('.sc-main-tab-btn[data-sc-main="' + target + '"]');
                    if (tabBtn) tabBtn.click();
                });
            }

            // viewshow also fires when coming back from another browser tab or a minimized window, so the intro
            // state is only reset the first time; after that the queue, the selection and a running job are kept.
            if (!viewShownBefore) {
                viewShownBefore = true;
                introJobId = null;
                currentSeriesId = null;
                currentSeasonId = null;
                stopIntroPoll();
                queueRunning = false;
                queueItems.forEach(function (it) { if (it.status === 'running') it.status = 'pending'; });
                view.querySelector('#seriesSearch').value = '';
                view.querySelector('#selectedSeriesId').value = '';
                view.querySelector('#selectedSeriesName').value = '';
                view.querySelector('#seriesDropdown').style.display = 'none';
                var selSeason = view.querySelector('#selectSeason');
                selSeason.disabled = true;
                selSeason.innerHTML = '<option value="">- Select a series first -</option>';
                view.querySelector('#btnAddToQueue').disabled = true;
                hideMarkers();
                showQueueView();
                renderQueue();
                loadSeries();
                moviesLoaded = false;
                if (view.querySelector('#selectSplitType').value === 'movie') loadMovies();
                loadIntroLastRun();
            } else if (introJobId) {
                // viewhide stopped the poll. A job that finished meanwhile is picked up and the queue moves on.
                startIntroPoll();
            } else if (!queueRunning) {
                // A job started elsewhere while this page was away.
                loadIntroLastRun();
            }

            // viewhide stops these polls, and loadMediaLastRun/loadMergeLastRun skip reconnecting while a job id is set.
            if (mediaJobId) startMediaPoll();
            if (mergeJobId) startMergePoll();
            startMediaJobWatch();

            // Back to the tab that was open; the click also reloads that tab's data.
            var tabBtn = view.querySelector('.sc-main-tab-btn[data-sc-main="' + lastMainTab + '"]')
                      || view.querySelector('.sc-main-tab-btn[data-sc-main="home"]');
            if (tabBtn) tabBtn.click();
        });

        view.addEventListener('viewhide', function () {
            stopIntroPoll();
            stopMediaPoll();
            stopMediaJobWatch();
            stopMergePoll();
        });
    };
});

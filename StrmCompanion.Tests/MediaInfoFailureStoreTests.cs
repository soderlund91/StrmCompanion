using System;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using StrmCompanion.ScheduledTasks;
using Xunit;

namespace StrmCompanion.Tests
{
    public class MediaInfoFailureStoreTests : IDisposable
    {
        private static readonly DateTime T0 = new DateTime(2026, 11, 7, 3, 5, 0, DateTimeKind.Utc);

        private readonly string _dir = Path.Combine(Path.GetTempPath(), "strmcompanion-tests-" + Guid.NewGuid().ToString("N"));
        private readonly string _path;
        private int[] _days = { 1, 3, 7 };

        public MediaInfoFailureStoreTests()
        {
            _path = Path.Combine(_dir, "sub", "failures.json");
        }

        public void Dispose()
        {
            if (Directory.Exists(_dir)) Directory.Delete(_dir, true);
        }

        private MediaInfoFailureStore New(string path = null) =>
            new MediaInfoFailureStore(path ?? _path, JsonSerializerProxy.Create(), NoOpLogger.Create(), () => _days);

        [Fact]
        public void Backoff_grows_and_stops_at_the_last_delay()
        {
            using (var store = New())
            {
                Assert.True(store.IsRetryDue(1, T0));

                store.RecordFailure(1, "dead", T0);
                Assert.False(store.IsRetryDue(1, T0.AddHours(1)));
                Assert.True(store.IsRetryDue(1, T0.AddDays(1).AddMinutes(-5)));

                store.RecordFailure(1, "dead", T0);
                Assert.False(store.IsRetryDue(1, T0.AddDays(2)));
                Assert.True(store.IsRetryDue(1, T0.AddDays(3)));

                store.RecordFailure(1, "dead", T0);
                Assert.False(store.IsRetryDue(1, T0.AddDays(6)));
                Assert.True(store.IsRetryDue(1, T0.AddDays(7)));

                for (var i = 0; i < 5; i++) store.RecordFailure(1, "dead", T0);
                Assert.True(store.IsRetryDue(1, T0.AddDays(7)));
            }
        }

        [Fact]
        public void Changed_delays_apply_to_items_that_already_failed()
        {
            using (var store = New())
            {
                _days = new[] { 10, 10, 10 };
                store.RecordFailure(1, "dead", T0);
                Assert.False(store.IsRetryDue(1, T0.AddDays(9)));

                _days = new[] { 1, 1, 1 };
                Assert.True(store.IsRetryDue(1, T0.AddDays(1)));
            }
        }

        [Fact]
        public void Out_of_range_delays_are_limited()
        {
            using (var store = New())
            {
                store.RecordFailure(1, "dead", T0);

                _days = new[] { 0, 0, 0 };
                Assert.False(store.IsRetryDue(1, T0.AddHours(1)));

                _days = new[] { int.MaxValue, int.MaxValue, int.MaxValue };
                Assert.False(store.IsRetryDue(1, T0.AddDays(300)));
                Assert.True(store.IsRetryDue(1, T0.AddDays(365)));
            }
        }

        [Fact]
        public void Manual_retry_makes_items_due_until_the_next_failure_and_keeps_the_count()
        {
            using (var store = New())
            {
                store.RecordFailure(1, "dead", T0);
                store.MakeAllDue();
                Assert.True(store.IsRetryDue(1, T0));

                store.RecordFailure(1, "still dead", T0);
                Assert.False(store.IsRetryDue(1, T0));
                Assert.Equal(2, store.Get(1).FailureCount);
            }
        }

        [Fact]
        public void Entries_can_be_removed_and_long_errors_are_cut()
        {
            using (var store = New())
            {
                store.RecordFailure(1, new string('x', 2000), T0);
                store.RecordFailure(2, "b", T0);
                store.RecordFailure(3, "c", T0);

                Assert.Equal(500, store.Get(1).LastError.Length);

                store.Clear(2);
                store.RemoveWhere(id => id == 3);
                Assert.Null(store.Get(2));
                Assert.Null(store.Get(3));
                Assert.NotNull(store.Get(1));
            }
        }

        [Fact]
        public void Data_survives_a_reload_without_saving_computed_values()
        {
            using (var store = New())
            {
                store.RecordFailure(1, "dead", T0);
                store.Flush();
            }

            Assert.True(File.Exists(_path));
            Assert.False(File.Exists(_path + ".tmp"));

            using (var reloaded = New())
            {
                var failure = reloaded.Get(1);
                Assert.Equal("dead", failure.LastError);
                Assert.Equal(T0, failure.GetLastAttemptUtc());
                Assert.False(reloaded.IsRetryDue(1, T0.AddHours(1)));
            }
        }

        [Fact]
        public async Task Changes_are_saved_by_the_timer()
        {
            using (var store = New())
            {
                store.RecordFailure(1, "dead", T0);
                await Task.Delay(6000);
                using (var other = New())
                    Assert.NotNull(other.Get(1));
            }
        }

        [Fact]
        public void Records_after_dispose_do_not_throw_and_can_still_be_saved()
        {
            var store = New();
            store.Dispose();
            store.RecordFailure(1, "late", T0);
            store.Flush();

            using (var reloaded = New())
                Assert.NotNull(reloaded.Get(1));
        }

        [Fact]
        public void Corrupt_file_starts_empty_and_is_replaced()
        {
            Directory.CreateDirectory(_dir);
            var path = Path.Combine(_dir, "bad.json");
            File.WriteAllText(path, "{not json");

            using (var store = New(path))
            {
                Assert.Null(store.Get(1));
                store.RecordFailure(1, "x", T0);
                store.Flush();
            }

            using (var reloaded = New(path))
                Assert.NotNull(reloaded.Get(1));
        }

        [Fact]
        public void Failed_write_does_not_throw()
        {
            var blocked = Path.Combine(_dir, "blocked");
            Directory.CreateDirectory(blocked);

            var store = New(blocked);
            store.RecordFailure(1, "x", T0);
            store.Flush();
            store.Dispose();
        }

        [Fact]
        public void Concurrent_updates_are_all_counted()
        {
            using (var store = New())
            {
                Parallel.For(0, 2000, i => store.RecordFailure(100 + i % 10, "c", T0));
                Assert.All(Enumerable.Range(100, 10), id => Assert.Equal(200, store.Get(id).FailureCount));
            }
        }
    }
}

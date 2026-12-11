using System;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using StrmCompanion.ScheduledTasks;
using Xunit;

namespace StrmCompanion.Tests
{
    public class MediaInfoProbeLimiterTests
    {
        private int _current;
        private int _max;
        private int _limit = 2;

        public MediaInfoProbeLimiterTests()
        {
            MediaInfoProbeLimiter.GetConfiguredLimit = () => _limit;
        }

        private async Task Work(CancellationToken ct, int ms = 20)
        {
            using (await MediaInfoProbeLimiter.AcquireAsync(ct))
            {
                var current = Interlocked.Increment(ref _current);
                int max;
                while (current > (max = Volatile.Read(ref _max)) &&
                       Interlocked.CompareExchange(ref _max, current, max) != max) { }
                await Task.Delay(ms);
                Interlocked.Decrement(ref _current);
            }
        }

        [Fact]
        public async Task Many_callers_respect_the_limit()
        {
            await Task.WhenAll(Enumerable.Range(0, 100).Select(_ => Task.Run(() => Work(CancellationToken.None))));
            Assert.Equal(2, _max);
        }

        [Fact]
        public async Task Cancelled_waiters_do_not_lose_slots()
        {
            using (var cts = new CancellationTokenSource())
            {
                var blockers = Enumerable.Range(0, 2).Select(_ => Work(CancellationToken.None, 200)).ToArray();
                var queued = Enumerable.Range(0, 50).Select(_ => Work(cts.Token)).ToArray();
                await Task.Delay(50);
                cts.Cancel();
                await Task.WhenAll(blockers);

                var cancelled = 0;
                foreach (var task in queued)
                {
                    try { await task; }
                    catch (OperationCanceledException) { cancelled++; }
                }
                Assert.Equal(50, cancelled);
            }

            _max = 0;
            await Task.WhenAll(Enumerable.Range(0, 20).Select(_ => Work(CancellationToken.None)));
            Assert.Equal(2, _max);
        }

        [Fact]
        public async Task Raised_limit_applies_to_queued_work()
        {
            var run = Enumerable.Range(0, 60).Select(_ => Work(CancellationToken.None)).ToArray();
            await Task.Delay(30);
            _limit = 5;
            await Task.WhenAll(run);
            Assert.Equal(5, _max);
        }

        [Fact]
        public async Task Lowered_limit_applies_to_queued_work()
        {
            var run = Enumerable.Range(0, 30).Select(_ => Work(CancellationToken.None)).ToArray();
            await Task.Delay(10);
            _limit = 1;
            await Task.Delay(60);
            _max = 0;
            await Task.WhenAll(run);
            Assert.Equal(1, _max);
        }

        [Fact]
        public async Task Invalid_limit_falls_back_to_one()
        {
            _limit = 0;
            var work = Task.WhenAll(Enumerable.Range(0, 5).Select(_ => Work(CancellationToken.None)));
            Assert.Same(work, await Task.WhenAny(work, Task.Delay(5000)));
            Assert.Equal(1, _max);
        }
    }
}

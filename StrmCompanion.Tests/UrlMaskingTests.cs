using StrmCompanion.ScheduledTasks;
using Xunit;

namespace StrmCompanion.Tests
{
    public class UrlMaskingTests
    {
        [Theory]
        [InlineData("Failed to open https://user:secret@host.example/live/a/b/1.ts: 403", "Failed to open <url>: 403")]
        [InlineData("http://host.example/x and rtmp://other/y", "<url> and <url>")]
        [InlineData("(see http://host.example/x).", "(see <url>).")]
        [InlineData("No video stream found", "No video stream found")]
        [InlineData(null, null)]
        public void Urls_are_masked(string text, string expected)
        {
            Assert.Equal(expected, MediaInfoScheduledTask.MaskUrls(text));
        }
    }
}

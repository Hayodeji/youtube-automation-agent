require('dotenv').config({ override: true });
const fs = require('fs');
const path = require('path');
const { CredentialManager } = require('../utils/credential-manager');

const SHORT_VIDEO_PATH = path.resolve('data/shorts/short_roman_concrete/How_Roman_Concrete_Heals_Short_Clean_9x16.mp4');

async function main() {
  const parentVideoId = process.argv[2];
  if (!parentVideoId) {
    throw new Error('Please provide the parent video ID as the first argument: node scripts/publish_episode_3_short.js <PARENT_VIDEO_ID>');
  }

  const parentUrl = `https://www.youtube.com/watch?v=${parentVideoId}`;
  console.log(`=== Publishing Paired Short for Episode 3 ===`);
  console.log(`Video File: ${SHORT_VIDEO_PATH}`);
  console.log(`Parent Episode: ${parentUrl}`);

  if (!fs.existsSync(SHORT_VIDEO_PATH)) {
    throw new Error(`Short video file not found: ${SHORT_VIDEO_PATH}`);
  }

  const cm = new CredentialManager();
  await cm.initialize();
  const youtube = cm.getYouTubeClient();

  const title = "How Roman Concrete Heals Its Own Cracks! 🏛️🌊 #shorts #history #ancientrome";
  const description = `Modern concrete bridges crumble in 50 years—yet ancient Roman harbors get stronger over 2,000 years! Here is the 2023 MIT discovery behind self-healing lime clasts.\n\nWatch the full documentary on BunnyTales Studio:\n${parentUrl}\n\n#Shorts #AncientRome #Pantheon #Engineering #History #BunnyTalesStudio`;
  const tags = ["Shorts", "Ancient Rome", "Roman Concrete", "Self-Healing Concrete", "Pantheon", "Engineering", "History", "BunnyTales Studio"];

  console.log('Uploading Short to YouTube (Public)...');
  const res = await youtube.videos.insert({
    part: 'snippet,status',
    requestBody: {
      snippet: {
        title,
        description,
        tags,
        categoryId: '27',
        defaultLanguage: 'en'
      },
      status: {
        privacyStatus: 'public',
        selfDeclaredMadeForKids: false
      }
    },
    media: {
      mimeType: 'video/mp4',
      body: fs.createReadStream(SHORT_VIDEO_PATH)
    }
  });

  const shortId = res.data.id;
  const shortUrl = `https://www.youtube.com/shorts/${shortId}`;
  console.log(`\n🎉 SUCCESS! Paired Short published to YouTube:`);
  console.log(`- Short ID: ${shortId}`);
  console.log(`- Short URL: ${shortUrl}`);

  // Post pinned top comment
  console.log('\nPosting pinned comment with full episode link...');
  try {
    await youtube.commentThreads.insert({
      part: 'snippet',
      requestBody: {
        snippet: {
          videoId: shortId,
          topLevelComment: {
            snippet: {
              textOriginal: `🐰 Watch the full documentary mystery here ➡️ ${parentUrl}`
            }
          }
        }
      }
    });
    console.log('✅ Comment posted successfully!');
  } catch (err) {
    console.error('Comment warning:', err.message);
  }

  console.log('\n======================================================');
  console.log('📌 YOUTUBE STUDIO ACTION REQUIRED (2 CLICKS):');
  console.log(`1. Open this direct Studio link:`);
  console.log(`   https://studio.youtube.com/video/${shortId}/edit`);
  console.log(`2. Under "Related video", select:`);
  console.log(`   Episode #3 ("How Roman Concrete Still Heals Its Own Cracks After 2,000 Years!")`);
  console.log(`3. Click "Save"`);
  console.log('======================================================\n');

  return { shortId, shortUrl };
}

main().catch(err => {
  console.error('Short publishing failed:', err);
  process.exit(1);
});


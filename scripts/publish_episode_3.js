require('dotenv').config({ override: true });
const fs = require('fs');
const path = require('path');
const { CredentialManager } = require('../utils/credential-manager');

const PROD_ID = 'prod_episode3_roman_concrete';
const VIDEO_PATH = path.resolve(`data/videos/${PROD_ID}_burned.mp4`);
const THUMBNAIL_PATH = path.resolve('data/assets/thumbnail_roman_concrete_episode3.jpg');

async function main() {
  console.log('=== Publishing Episode 3 to YouTube ===');
  console.log(`Video File: ${VIDEO_PATH}`);
  console.log(`Thumbnail: ${THUMBNAIL_PATH}`);

  if (!fs.existsSync(VIDEO_PATH)) {
    throw new Error(`Video file not found: ${VIDEO_PATH}`);
  }
  if (!fs.existsSync(THUMBNAIL_PATH)) {
    throw new Error(`Thumbnail file not found: ${THUMBNAIL_PATH}`);
  }

  const cm = new CredentialManager();
  await cm.initialize();
  const youtube = cm.getYouTubeClient();

  const title = "How Roman Concrete Still Heals Its Own Cracks After 2,000 Years! 🏛️🌊";
  const description = `Modern concrete bridges crack and crumble after just 50 years—yet ancient Roman harbors and the Pantheon dome are still rock-solid after 2,000 years! Even crazier: ocean water actually makes them stronger over time!\n\nIn this episode, Bunny explores the 2023 MIT scientific breakthrough that solved this 2,000-year-old mystery: "Hot Mixing" and self-healing lime clasts.\n\nTimestamps:\n0:00 The 2,000-Year Miracle\n0:23 Welcome to BunnyTales Studio\n0:42 The Clumsy Builder Myth\n1:03 The Hot Mixing Secret\n1:28 The Sleeping First-Aid Kit\n1:41 Nature's Instant Band-Aid\n2:04 The Ocean Supercharge\n2:28 The Pantheon Proof\n2:51 The Green Revolution\n3:13 Wrap-Up & Subscribe\n\n#RomanConcrete #AncientEngineering #History #Science #BunnyTalesStudio #Archaeology #Pantheon`;

  const tags = [
    "Roman Concrete", "Ancient Rome", "Pantheon", "Self-Healing Concrete",
    "Ancient Engineering", "History Documentary", "Science", "Archaeology",
    "BunnyTales Studio", "MIT Discovery", "Hot Mixing", "Tobermorite"
  ];

  console.log('Uploading full video to YouTube (Public)...');
  const res = await youtube.videos.insert({
    part: 'snippet,status',
    requestBody: {
      snippet: {
        title,
        description,
        tags,
        categoryId: '27', // Education
        defaultLanguage: 'en'
      },
      status: {
        privacyStatus: 'public',
        selfDeclaredMadeForKids: false
      }
    },
    media: {
      mimeType: 'video/mp4',
      body: fs.createReadStream(VIDEO_PATH)
    }
  });

  const videoId = res.data.id;
  const videoUrl = `https://www.youtube.com/watch?v=${videoId}`;
  console.log(`\n🎉 SUCCESS! Episode 3 uploaded:`);
  console.log(`- Video ID: ${videoId}`);
  console.log(`- Video URL: ${videoUrl}`);

  // Apply custom thumbnail
  console.log('\nApplying custom thumbnail...');
  try {
    await youtube.thumbnails.set({
      videoId,
      media: {
        mimeType: 'image/jpeg',
        body: fs.createReadStream(THUMBNAIL_PATH)
      }
    });
    console.log('✅ Custom thumbnail applied successfully!');
  } catch (err) {
    console.error('Thumbnail upload warning:', err.message);
  }

  // Post pinned top comment
  console.log('\nPosting top pinned question in comments...');
  try {
    await youtube.commentThreads.insert({
      part: 'snippet',
      requestBody: {
        snippet: {
          videoId,
          topLevelComment: {
            snippet: {
              textOriginal: `🐰 Which part of the Roman concrete secret blew your mind most: the boiling "hot mixing", or the fact that seawater actually makes it STRONGER? Let me know below! 👇`
            }
          }
        }
      }
    });
    console.log('✅ Top question comment pinned!');
  } catch (err) {
    console.error('Comment warning:', err.message);
  }

  return { videoId, videoUrl };
}

main().catch(err => {
  console.error('Publishing failed:', err);
  process.exit(1);
});


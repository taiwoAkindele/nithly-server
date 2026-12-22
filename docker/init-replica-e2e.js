/* global db, rs, sleep */

const replicaSet = {
  _id: 'nithly-e2e',
  members: [{ _id: 0, host: 'mongo-e2e:27017' }],
};

try {
  const status = rs.status();
  if (status.set !== replicaSet._id) {
    throw new Error('Unexpected replica set on the end-to-end test MongoDB volume.');
  }
} catch (error) {
  if (error.codeName !== 'NotYetInitialized') {
    throw error;
  }
  rs.initiate(replicaSet);
}

const deadline = Date.now() + 60_000;
while (!db.hello().isWritablePrimary) {
  if (Date.now() >= deadline) {
    throw new Error('The development replica set did not elect a primary.');
  }
  sleep(1000);
}

console.log('Nithly end-to-end test MongoDB replica set is ready.');

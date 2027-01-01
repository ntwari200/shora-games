/**
 * SHORA GAMES - ENVIRONMENT-AWARE MAINTENANCE CHECK
 * Shared by production and staging pages.
 *
 * IMPORTANT:
 * - Staging pages must only read staging Firebase.
 * - Production pages must only read production Firebase.
 * - Reuse an existing app for the same project when available.
 * - Use a named app when another project already owns [DEFAULT].
 */
(function () {
    function isMaintenancePage() {
        return window.location.pathname.includes('maintenance.html');
    }

    function getFirebaseConfig() {
        const isStaging = /staging/i.test(window.location.hostname);

        if (isStaging) {
            return {
                apiKey: 'AIzaSyD-OItAB3yLHOO2m_ThaPl1hWu478RGgNs',
                authDomain: 'shora-games-staging.firebaseapp.com',
                databaseURL: 'https://shora-games-staging-default-rtdb.europe-west1.firebasedatabase.app',
                projectId: 'shora-games-staging',
                storageBucket: 'shora-games-staging.firebasestorage.app',
                messagingSenderId: '933005886181',
                appId: '1:933005886181:web:42d3448c0b31df12e70a0c'
            };
        }

        return {
            apiKey: 'AIzaSyDTcM9aUFhOpJTdQTSZAF_1XMEt6GL48Hs',
            authDomain: 'shora-games.firebaseapp.com',
            projectId: 'shora-games',
            databaseURL: 'https://shora-games-default-rtdb.firebaseio.com/'
        };
    }

    async function checkMaintenanceStatus() {
        try {
            const [{ initializeApp, getApps }, { getDatabase, ref, onValue }] =
                await Promise.all([
                    import('https://www.gstatic.com/firebasejs/10.10.0/firebase-app.js'),
                    import('https://www.gstatic.com/firebasejs/10.10.0/firebase-database.js')
                ]);

            const config = getFirebaseConfig();
            const existingApp = getApps().find(
                app => app.options.projectId === config.projectId
            );

            // Reuse the app for this Firebase project. If another project
            // already owns [DEFAULT], create a named maintenance app.
            const app = existingApp || initializeApp(
                config,
                config.projectId === 'shora-games' ? 'maintenance-production' : 'maintenance-staging'
            );

            const db = getDatabase(app);
            const maintenanceRef = ref(db, 'maintenance');

            onValue(maintenanceRef, snapshot => {
                if (isMaintenancePage()) return;

                const data = snapshot.val();
                if (data && data.enabled === true) {
                    console.log('Shora maintenance mode is enabled.');
                    window.location.href = '/maintenance.html';
                }
            }, error => {
                console.error('Maintenance status read failed:', error);
            });
        } catch (error) {
            // A maintenance-check failure must not crash the page's
            // authentication or application scripts.
            console.error('Maintenance check could not start:', error);
        }
    }

    checkMaintenanceStatus();
})();
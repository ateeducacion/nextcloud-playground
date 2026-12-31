import { NEXTCLOUD_ROOT } from "./bootstrap-paths.js";

/**
 * PHP that prints, as JSON, the names of the occ commands of the enabled apps
 * that do not come with Nextcloud: those of the blueprint. occ does not tell
 * which app a command belongs to, so this reads their info.xml as occ does.
 */
export function buildAppCommandsScript() {
  return `<?php
unset($_SERVER['REQUEST_URI']);
chdir('${NEXTCLOUD_ROOT}');
require '${NEXTCLOUD_ROOT}/lib/base.php';
$apps = \\OCP\\Server::get(\\OCP\\App\\IAppManager::class);
$apps->loadApps();
$names = [];
// getInstalledApps() is the name of getEnabledApps() before Nextcloud 32.
$enabled = method_exists($apps, 'getEnabledApps') ? $apps->getEnabledApps() : $apps->getInstalledApps();
foreach ($enabled as $app) {
    if ($apps->isShipped($app)) {
        continue;
    }
    foreach ($apps->getAppInfo($app)['commands'] ?? [] as $class) {
        try {
            // Since Nextcloud 35, a class or its methods can be commands by attribute.
            $reflection = new ReflectionClass($class);
            $attributes = [];
            foreach ([$reflection, ...$reflection->getMethods(ReflectionMethod::IS_PUBLIC)] as $part) {
                array_push($attributes, ...$part->getAttributes('OCP\\Console\\Attribute\\AsCommand'));
            }
            foreach ($attributes as $attribute) {
                $names[] = $attribute->newInstance()->name;
            }
            if (!$attributes) {
                $names[] = \\OCP\\Server::get($class)->getName();
            }
        } catch (\\Throwable $e) {
            // occ cannot load it either.
        }
    }
}
echo json_encode($names);
`;
}

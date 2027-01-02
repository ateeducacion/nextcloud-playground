<?php

declare(strict_types=1);

namespace OCA\ConsoleProbe\Command;

use OCP\Console\Attribute\AsCommand;
use OCP\Console\IOutput;

// The commands by attribute of Nextcloud 35. Earlier versions ignore them.
class Attributes {
	#[AsCommand('probe:attribute')]
	public function attribute(IOutput $output): int {
		$output->writeln('From an attribute');
		return 0;
	}
}
